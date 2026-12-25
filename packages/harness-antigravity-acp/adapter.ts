// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  AdapterCapabilities,
  Call,
  Context,
  EnvironmentView,
  PromptSendInput,
  Registration,
  RetireResult,
  SessionCreateInput,
  SessionFact,
  SessionFailureFact,
  SessionID,
  SessionIdentityFact,
  SessionsListInput,
  StartInput,
  StartResult,
  StopResult,
  StreamID,
} from "@otk/contract";
import { AcpError, type AcpPeer } from "./rpc.ts";
import {
  AdapterFailure,
  agentCapabilities,
  expectObject,
  expectText,
  initialize,
  isProviderAuthError,
  logProtocol,
  nativeFailure,
  object,
  PROVIDER_AUTH_PROBLEM,
  requestBudget,
  text,
} from "./acp.ts";
import { antigravitySessionID as ids } from "./ids.ts";
import {
  agentCatalog,
  configCatalog,
  filterDirectoryAgents,
  modelCatalog,
  selection,
} from "./catalogs.ts";
import { DirectoryCatalog } from "./directory-catalog.ts";
import type { TimingOptions } from "./deadline.ts";
import { type HistoryRecord, SessionHistory } from "./history.ts";
import { AgentLink, linkUnavailable } from "./link.ts";
import {
  applySelection,
  confirmedSelection,
  isRefusedChoice,
  ModeSelection,
  restoreSelection,
  SelectionStore,
  type StoredSelection,
} from "./selection.ts";
import {
  type ListScan,
  nativeList,
  requireCompleteList,
  session,
  sessionPage,
} from "./sessions.ts";
import {
  PermissionQueue,
  permissionRequest,
  permissionResponse,
} from "./permissions.ts";
import {
  acpActivityFact,
  type AcpTerminal,
  promptBlocks,
  Transcript,
} from "./transcript.ts";
import { acpArgv, checkDependencies } from "./profile.ts";
import {
  failureState,
  nextRevision,
  type TurnFailure,
  turnFailure,
} from "./outcome.ts";
import { promptTokens } from "./usage.ts";
import { blocksPrompt, type RunSettlement, TurnRun } from "./turns.ts";
import { joined } from "./work.ts";

type SessionState = HistoryRecord & {
  pending?: TurnRun;
  opening?: TurnRun;
  resuming?: AcpPeer;
  resumeCatalog?: unknown;
  savedSelection?: StoredSelection;
  activeRun?: TurnRun;
  lastTerminal?: AcpTerminal;
  activating?: Promise<void>;
  permissionsStream?: StreamID;
  failure?: SessionFailureFact;
  failureRevision: number;
};

/** The agent speaks only ACP; publication is a one-way port. */
export class AntigravityAdapter implements Adapter {
  readonly #records = new Map<SessionID, SessionState>();
  readonly #held = new Set<SessionID>();
  readonly #history: SessionHistory;
  readonly #permissions: PermissionQueue;
  readonly #directoryCatalog: DirectoryCatalog;
  readonly #selections: SelectionStore;
  readonly #modes = new ModeSelection(() =>
    this.context.report.status({ changed: ["catalogs.directory"] })
  );
  #generation = crypto.randomUUID();
  #count = 0;
  #stream?: StreamID;
  #link?: AgentLink;
  #native?: ReturnType<typeof agentCapabilities>;
  #life?: AbortController;
  #environment?: EnvironmentView;
  #availability:
    | "connecting"
    | "connected"
    | "auth-unavailable"
    | "unavailable" = "connecting";
  #recycled = false;
  #bootstrapped = false;
  // Keep the publication watermark even when stop() clears session records.
  #failureRevision = 0;

  constructor(
    readonly context: Context,
    readonly requestms = 15_000,
    readonly coldms = 90_000,
    private readonly timing?: TimingOptions,
  ) {
    this.#permissions = new PermissionQueue(context, () => this.#stream);
    this.#selections = new SelectionStore(context);
    this.#directoryCatalog = new DirectoryCatalog(
      context,
      () => this.#life,
      () => this.#environment,
      () => this.#availability === "connected",
      (signal, finite) => this.#signal(signal, finite),
    );
    this.#history = new SessionHistory({
      report: context.report,
      state: () => ({
        stream: this.#stream,
        peer: this.#link?.peer,
        load: this.#native?.load,
        generation: this.#generation,
      }),
      active: () => this.#active(),
      record: (id, signal) => this.#record(id, signal),
      pipe: (signal) => this.#pipe(signal),
      signal: (signal, finite) => this.#signal(signal, finite),
      requestSignal: (method, signal) => this.#requestSignal(method, signal),
      diagnostics: (signal) => this.#peerDiagnostics(signal),
      read: (peer, method, params, signal) =>
        this.#read(peer, method, params, signal),
      setup: (value) => this.#setup(value),
      setCatalog: (record, raw) => this.#setCatalog(record, raw),
      recoverAuth: () => {
        if (this.#availability === "auth-unavailable") this.#reportConnected();
      },
      authUnavailable: () => this.#reportAuthUnavailable(),
    });
  }

  readonly sessions: Adapter["sessions"] = {
    identities: (input, call) => this.#identities(input.ids, call.signal),
    get: async ({ id }, call) => {
      const record = await this.#record(id, call.signal);
      return {
        session: {
          ...record.value,
          selection: selection(record.config),
          failure: this.#currentFailure(record),
        },
      };
    },
    list: (input, call) => this.#listSessions(input, call.signal),
    children: ({ id }, call) => {
      ids.decode(id);
      call.signal.throwIfAborted();
      return Promise.resolve({ items: [] });
    },
  };
  readonly messages: Adapter["messages"] = {
    list: (input, call) => this.#history.listMessages(input, call.signal),
  };

  get capabilities(): AdapterCapabilities {
    return {
      "sessions.create": {
        idempotency: "none",
        create: (input, call) => this.#createSession(input, call),
      },
      "sessions.live": {
        hold: async ({ ids }, call) => {
          await this.#hold(ids, call.signal);
          return {};
        },
        release: ({ ids }) => {
          for (const id of ids) this.#held.delete(id);
          return Promise.resolve({});
        },
      },
      prompt: {
        send: (input, call) => this.#prompt(input, call),
        abort: ({ id }, call) => this.#abort(id, call),
      },
      permissions: {
        list: ({ id }, call) => this.#permissions.list(id, call),
        reply: (input, call) => this.#permissions.reply(input, call),
      },
      "catalogs.directory": {
        watch: async (_input, call) =>
          filterDirectoryAgents(
            await this.#directoryCatalog.watch(call.signal),
            this.#modes.refused,
          ),
        demand: (input, call) =>
          this.#directoryCatalog.demand(input, call.signal),
        refresh: (_input, call) => this.#directoryCatalog.refresh(call.signal),
      },
      "catalogs.session": {
        models: this.#directoryCatalog.models
          ? async ({ id }, call) =>
            modelCatalog((await this.#record(id, call.signal)).config)
          : undefined,
        agents: this.#directoryCatalog.agents
          ? async ({ id }, call) => ({
            items: agentCatalog(
              (await this.#record(id, call.signal)).config,
              this.#modes.refused,
            ),
          })
          : undefined,
      },
    };
  }

  #now() {
    return this.context.clock?.now({}, {
      signal: this.#signal(undefined, false),
    }).now ?? Date.now();
  }

  async #pipe(signal: AbortSignal) {
    const { home, process } = this.#environment?.facets ?? {};
    if (!home || !process?.pipe) {
      throw new AdapterFailure(
        "dependency-missing",
        "The agent needs a private home and piped process execution.",
        "unavailable",
      );
    }
    const run = await process.pipe({ argv: acpArgv(home.path) }, { signal });
    // Drain native diagnostics without exposing private agent output.
    void run.stderr.pipeTo(new WritableStream()).catch(
      function stderrClosed() {},
    );
    return run;
  }

  async start({ environment }: StartInput, call: Call): Promise<StartResult> {
    if (this.#life) throw new Error("ACP adapter already started");
    const life = this.#life = new AbortController();
    this.#environment = environment;
    this.context.report.status({ state: "connecting" });
    const link = this.#link = new AgentLink({
      pipe: (signal) => this.#pipe(signal),
      handler: (signal) => ({
        ...this.#peerDiagnostics(signal),
        notification: (method, params) => {
          if (!signal.aborted && method === "session/update") {
            this.#update(params);
          }
        },
        request: (method, params) => {
          if (signal.aborted || method !== "session/request_permission") {
            return Promise.reject(new AcpError(-32601));
          }
          return this.#ask(params);
        },
      }),
      initialize: (peer, signal) => this.#initialize(peer, signal),
      retireRuns: (reason) => this.#retireRuns(reason),
      disconnected: () => this.#disconnect(life),
    });
    try {
      await link.start(call.signal);
      return {};
    } catch (cause) {
      if (this.#life === life) await this.stop();
      throw nativeFailure(cause, false);
    }
  }

  async #initialize(peer: AcpPeer, signal: AbortSignal) {
    this.#stream ??= this.context.report.open({}).stream;
    const native = agentCapabilities(
      await this.#read(peer, "initialize", initialize, signal),
    );
    signal.throwIfAborted();
    await this.#directoryCatalog.ensureCached(signal);
    signal.throwIfAborted();
    if (native.list) {
      try {
        await peer.call("session/list", {}, this.#signal(signal));
      } catch (cause) {
        signal.throwIfAborted();
        if (!isProviderAuthError(cause)) throw cause;
        this.#native = native;
        this.#flushRecycle();
        this.#reportAuthUnavailable();
        return;
      }
    }
    signal.throwIfAborted();
    this.#native = native;
    this.#flushRecycle();
    this.#reportConnected();
  }

  #peerDiagnostics(signal: AbortSignal) {
    let strayLogged = false, dropLogged = false;
    return {
      stray: (line: string) => {
        if (signal.aborted) return;
        if (
          line.trimStart().startsWith(
            "Open the following link to authenticate the ACP server:",
          )
        ) {
          this.#reportAuthUnavailable();
        } else if (!strayLogged) {
          strayLogged = true;
          this.context.log({
            text: "Ignored non-frame Antigravity ACP output.",
          });
        }
      },
      dropped: () => {
        if (signal.aborted || dropLogged) return;
        dropLogged = true;
        this.context.log({
          text: "Dropped a malformed Antigravity ACP update.",
        });
      },
    };
  }

  #reportConnected() {
    if (this.#availability === "connected") return;
    const signedIn = this.#availability === "auth-unavailable";
    this.#availability = "connected";
    this.context.report.status({
      state: "connected",
      problem: null,
      runtimeVersion: this.#native?.version,
      changed: ["catalogs.directory"],
    });
    if (!this.#bootstrapped && this.#stream) {
      this.#bootstrapped = true;
      this.context.report.projects({
        stream: this.#stream,
        authority: "unknown",
      });
      this.context.report.sessions({
        stream: this.#stream,
        bootstrapped: true,
      });
    }
    if (signedIn) void this.#directoryCatalog.fetchCliModels();
  }

  #reportAuthUnavailable() {
    if (this.#availability === "auth-unavailable") return;
    this.#availability = "auth-unavailable";
    this.#directoryCatalog.abort();
    this.context.report.status({
      state: "unavailable",
      problem: PROVIDER_AUTH_PROBLEM,
      changed: ["catalogs.directory"],
    });
  }

  #invalidateTranscripts(stream: StreamID) {
    for (const session of this.#records.keys()) {
      this.context.report.transcript({ stream, session, invalid: {} });
    }
  }

  #flushRecycle() {
    if (!this.#recycled) return;
    this.#recycled = false;
    this.#history.reset();
    if (this.#stream) this.#invalidateTranscripts(this.#stream);
  }

  #disconnect(life: AbortController) {
    if (this.#life !== life || life.signal.aborted) return;
    this.#recycled = false;
    this.#permissions.retire();
    if (this.#stream) {
      this.#invalidateTranscripts(this.#stream);
      this.context.report.close({ stream: this.#stream });
      this.#stream = undefined;
    }
    life.abort();
    this.#availability = "unavailable";
    this.#bootstrapped = false;
    this.#generation = crypto.randomUUID();
    this.context.report.status({
      state: "unavailable",
      problem: {
        outcome: "unavailable",
        code: "native.unavailable",
        text:
          "Antigravity stopped responding and could not be restarted after 3 attempts.",
      },
      changed: ["catalogs.directory"],
    });
  }

  #retireRuns(reason?: string) {
    if (reason) {
      this.#recycled = true;
      if (this.#availability === "connected") {
        this.#availability = "connecting";
      }
    }
    const removed: SessionID[] = [];
    const failure = {
      kind: "native",
      message: "The Antigravity process stopped during execution.",
    };
    for (const [id, record] of this.#records) {
      record.pending?.cancel();
      record.opening?.cancel();
      this.#finishRun(
        record,
        reason ? { failure } : { interrupted: true },
        true,
      );
      if (reason && record.fresh) {
        this.#records.delete(id);
        this.#held.delete(id);
        removed.push(id);
      }
    }
    if (removed.length && this.#stream) {
      this.context.report.sessions({ stream: this.#stream, remove: removed });
    }
    this.#permissions.retire();
  }

  async stop(): Promise<StopResult> {
    const life = this.#life, link = this.#link;
    this.#retireRuns();
    this.#life = undefined;
    this.#link = undefined;
    this.#native = undefined;
    this.#availability = "connecting";
    this.#recycled = false;
    this.#bootstrapped = false;
    if (this.#stream) this.context.report.close({ stream: this.#stream });
    this.#stream = undefined;
    this.#environment = undefined;
    this.#records.clear();
    this.#held.clear();
    this.#history.reset();
    const cliModelsDone = this.#directoryCatalog.reset();
    this.#generation = crypto.randomUUID();
    life?.abort();
    await Promise.all([link?.stop(), cliModelsDone]);
    return {};
  }

  retire(): Promise<RetireResult> {
    return this.stop();
  }

  #active() {
    const peer = this.#link?.peer;
    if (!peer || !this.#native || this.#life?.signal.aborted !== false) {
      throw linkUnavailable();
    }
    return peer;
  }

  #ready(signal: AbortSignal) {
    if (!this.#link || this.#life?.signal.aborted !== false) {
      throw linkUnavailable();
    }
    return this.#link.ready(signal);
  }

  #signal(signal?: AbortSignal, finite = true, budget = this.requestms) {
    const sources = [
      this.#life?.signal,
      signal,
      finite ? AbortSignal.timeout(budget) : undefined,
    ].filter(function present(value): value is AbortSignal {
      return value !== undefined;
    });
    return AbortSignal.any(sources);
  }

  #requestSignal(method: string, signal?: AbortSignal) {
    return this.#signal(
      signal,
      true,
      requestBudget(method, this.requestms, this.coldms),
    );
  }

  async #read(
    peer: AcpPeer,
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ) {
    try {
      const result = await peer.call(
        method,
        params,
        this.#requestSignal(method, signal),
      );
      if (method === "initialize") logProtocol(result, this.context);
      if (
        method !== "initialize" && this.#availability === "auth-unavailable"
      ) {
        this.#reportConnected();
      }
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (isProviderAuthError(error)) this.#reportAuthUnavailable();
      if (method === "session/set_config_option" && isRefusedChoice(error)) {
        throw error;
      }
      throw nativeFailure(error, false);
    }
  }

  #list(directory?: string, signal?: AbortSignal, scan?: ListScan) {
    const peer = this.#active();
    if (!this.#native?.list) {
      throw new AdapterFailure(
        "unsupported",
        "ACP session listing is unavailable",
        "unavailable",
      );
    }
    const source = nativeList(
      (params) => this.#read(peer, "session/list", params, signal),
      directory,
      scan,
    );
    const records = this.#records;
    return (async function* () {
      for await (const row of source) {
        const existing = records.get(row.id);
        if (existing) {
          existing.fresh = false;
          existing.persisted = true;
        }
        yield row;
      }
    })();
  }

  #listWithRecords(directory?: string, signal?: AbortSignal) {
    const peer = this.#active();
    const listed = this.#list(directory, signal);
    const records = this.#records;
    return (async function* () {
      const seen = new Set<SessionID>();
      for await (const row of listed) {
        seen.add(row.id);
        yield row;
      }
      for (const record of records.values()) {
        if (
          record.persisted || record.loaded !== peer ||
          seen.has(record.value.id)
        ) continue;
        if (
          directory !== undefined &&
          record.value.workspace?.path !== directory
        ) continue;
        yield { ...record.value };
      }
    })();
  }

  async #listSessions(input: SessionsListInput, signal: AbortSignal) {
    const generation = this.#generation;
    let result;
    try {
      result = await sessionPage(
        input,
        generation,
        this.#listWithRecords(input.workspace?.path, signal),
      );
    } catch (error) {
      signal.throwIfAborted();
      if (isProviderAuthError(error)) {
        this.#reportAuthUnavailable();
        return { items: [] };
      }
      throw error;
    }
    if (generation !== this.#generation) {
      throw new AdapterFailure(
        "native.unavailable",
        "ACP session list changed generation",
        "unavailable",
      );
    }
    return result;
  }

  async #identities(idsToFind: readonly SessionID[], signal: AbortSignal) {
    const keys = new Set(idsToFind.filter((id) => ids.is(id)));
    const items: SessionIdentityFact[] = [];
    if (!keys.size) return { items };
    this.#active();
    signal.throwIfAborted();
    if (this.#availability !== "auth-unavailable") {
      for (const id of [...keys]) {
        const record = this.#records.get(id);
        if (!record) continue;
        keys.delete(id);
        items.push({ id: record.value.id, workspace: record.value.workspace });
      }
      if (!keys.size) return { items };
    }
    const scan = { skipped: false };
    try {
      for await (const value of this.#list(undefined, signal, scan)) {
        if (keys.delete(value.id)) {
          items.push({ id: value.id, workspace: value.workspace });
        }
        if (!keys.size) break;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (isProviderAuthError(error)) {
        this.#reportAuthUnavailable();
        return { items: [] };
      }
      throw error;
    }
    if (keys.size) requireCompleteList(scan);
    return { items };
  }

  async #hold(keys: readonly SessionID[], signal: AbortSignal) {
    for (const id of keys) {
      signal.throwIfAborted();
      if (!ids.is(id)) continue;
      this.#held.add(id);
      const record = await this.#record(id, signal);
      this.#publish(record);
      await this.#history.ensureSnapshot(record, signal);
      if (record.activating) await joined(record.activating, signal);
    }
  }

  async #record(id: SessionID, signal: AbortSignal): Promise<SessionState> {
    ids.decode(id);
    const peer = this.#active();
    signal.throwIfAborted();
    const known = this.#records.get(id);
    if (known) return known;
    const scan = { skipped: false };
    try {
      for await (const value of this.#list(undefined, signal, scan)) {
        if (value.id !== id) continue;
        let savedSelection: StoredSelection | undefined;
        try {
          if (this.#native?.resume) {
            const storageSignal = this.#signal(signal);
            savedSelection = await this.#selections.get(id, storageSignal);
          }
        } catch {
          signal.throwIfAborted();
          if (this.#active() !== peer) throw linkUnavailable();
          this.context.log({ text: "Could not read ACP session selection." });
        }
        signal.throwIfAborted();
        if (this.#active() !== peer) throw linkUnavailable();
        const prior = this.#records.get(id);
        if (prior) return prior;
        const record: SessionState = {
          value,
          persisted: true,
          failureRevision: 0,
          savedSelection,
        };
        this.#records.set(id, record);
        return record;
      }
    } finally {
      signal.throwIfAborted();
    }
    requireCompleteList(scan);
    throw new AdapterFailure(
      "session",
      "That session is no longer available.",
      "rejected",
      { sessionAbsent: true },
    );
  }

  async #createSession(input: SessionCreateInput, { signal, operation }: Call) {
    if (input.parentID) {
      throw new AdapterFailure("unsupported", "Child creation is unavailable");
    }
    const directory = input.workspace.path;
    if (input.workspace.kind !== "directory" || !directory) {
      throw new AdapterFailure("params", "A session directory is required.");
    }
    const peer = await this.#ready(signal);
    await operation?.beforeEffect();
    signal.throwIfAborted();
    if (this.#link?.peer !== peer) throw linkUnavailable();
    let result: Record<string, unknown>;
    try {
      result = expectObject(
        await peer.call(
          "session/new",
          { cwd: directory, mcpServers: [] },
          this.#requestSignal("session/new", signal),
        ),
      );
      if (this.#link?.peer !== peer) {
        throw new Error("ACP process changed after session creation");
      }
      if (this.#availability === "auth-unavailable") this.#reportConnected();
    } catch (error) {
      if (isProviderAuthError(error)) this.#reportAuthUnavailable();
      throw nativeFailure(error, true);
    }
    const value = session({
      sessionId: result.sessionId,
      cwd: directory,
      title: input.title,
      updatedAt: new Date(this.#now()).toISOString(),
    });
    value.created = value.updated;
    const config = configCatalog(result);
    const record: SessionState = {
      value,
      loaded: peer,
      config,
      fresh: true,
      persisted: false,
      failureRevision: 0,
    };
    this.#records.set(value.id, record);
    this.#directoryCatalog.observe(config);
    this.#publish(record);
    return { session: { ...value, selection: selection(config) } };
  }

  #setup(value: SessionFact) {
    return {
      sessionId: ids.decode(value.id),
      cwd: value.workspace?.path,
      mcpServers: [],
    };
  }

  async #activate(peer: AcpPeer, record: SessionState, signal: AbortSignal) {
    signal.throwIfAborted();
    if (record.loaded === peer) return;
    if (!record.activating) {
      const method = this.#native?.resume ? "session/resume" : "session/load";
      if (method === "session/load" && !this.#native?.load) {
        throw new AdapterFailure(
          "unsupported",
          "ACP session reopening is unavailable",
        );
      }
      if (method === "session/resume") record.resuming = peer;
      const lifetime = this.#signal(undefined, false);
      record.activating = this.#read(
        peer,
        method,
        this.#setup(record.value),
        lifetime,
      ).then(async (result) => {
        let raw = Array.isArray(object(result)?.configOptions)
          ? result
          : record.resumeCatalog ?? result;
        if (record.resuming && record.savedSelection) {
          const restored = await restoreSelection(
            raw,
            record.savedSelection,
            this.#configWriter(peer, record, lifetime),
            this.#modes,
          );
          raw = restored.raw;
          await this.#selections.save(
            record.value.id,
            restored.savedChoices,
            this.#signal(lifetime),
          );
          record.savedSelection = restored.savedChoices;
        }
        lifetime.throwIfAborted();
        record.loaded = peer;
        this.#setCatalog(record, raw);
      }).finally(() => {
        record.activating = undefined;
        record.resuming = undefined;
        record.resumeCatalog = undefined;
      });
    }
    await joined(record.activating, signal);
  }

  #configWriter(peer: AcpPeer, record: SessionState, signal: AbortSignal) {
    const { sessionId } = this.#setup(record.value);
    return (configId: string, value: string) =>
      this.#read(peer, "session/set_config_option", {
        sessionId,
        configId,
        value,
      }, signal);
  }

  #saveSelection(record: SessionState) {
    const saved = record.savedSelection = confirmedSelection(record.config);
    return this.#selections.save(record.value.id, saved, this.#signal());
  }

  #setCatalog(record: HistoryRecord, raw: unknown) {
    const saved = this.#records.get(record.value.id)?.savedSelection;
    const next = configCatalog(raw, record.config);
    record.config = record.loaded ? next : this.#modes.preview(next, saved);
    this.#directoryCatalog.observe(next);
    if (this.#stream) {
      this.context.report.transcript({
        stream: this.#stream,
        session: record.value.id,
        state: { selection: selection(record.config) },
      });
    }
  }

  async #prompt(input: PromptSendInput, { signal, operation }: Call) {
    const peer = await this.#ready(signal), id = input.id;
    const stream = this.#stream;
    const record = await this.#record(id, signal);
    if (record.pending || record.opening) {
      return blocksPrompt(input.correlation);
    }
    if (
      input.mode !== undefined && input.mode !== "normal" ||
      input.delivery === "steer"
    ) {
      throw new AdapterFailure(
        "unsupported",
        "ACP only supports normal prompts when idle",
      );
    }
    const blocks = promptBlocks(input.parts, !!this.#native?.image);
    const run = record.pending = new TurnRun(input.correlation, this.timing);
    const preparing = AbortSignal.any([signal, run.preparation]);
    let settlement: RunSettlement = {};
    try {
      await this.#history.ensureSnapshot(record, preparing);
      const terminal = record.lastTerminal;
      if (record.loaded !== peer && this.#native?.resume) {
        // A live resume may open a native turn before this prompt is admitted.
        record.opening = run;
        record.pending = undefined;
      }
      await this.#activate(peer, record, preparing);
      preparing.throwIfAborted();
      if (record.activeRun || record.lastTerminal !== terminal) {
        return blocksPrompt(input.correlation);
      }
      record.pending = run;
      record.opening = undefined;
      if (this.#link?.peer !== peer) throw linkUnavailable();
      await operation?.beforeEffect();
      preparing.throwIfAborted();
      const sessionId = this.#setup(record.value).sessionId;
      const write = this.#configWriter(peer, record, preparing);
      await applySelection(
        () => record.config,
        input,
        async (configId, value) => {
          this.#setCatalog(record, await write(configId, value));
          await this.#saveSelection(record);
        },
        this.#modes,
      );
      preparing.throwIfAborted();
      if (this.#link?.peer !== peer) throw linkUnavailable();
      const startedAt = this.#now();
      run.dispatch(startedAt);
      record.pending = undefined;
      record.activeRun = run;
      record.fresh = false;
      const turn = record.turn = new Transcript(
        id,
        this.context.report,
        this.#stream,
        () => record.value.title,
        record.historyCount,
      );
      const response = peer.call("session/prompt", {
        sessionId,
        prompt: blocks,
      }, this.#signal(undefined, false));
      const execution = Promise.race([
        response.then((raw) => ({ raw })),
        run.retired.then(() => undefined),
      ]);
      run.watchInactivity(() => {
        this.#timeoutRun(record, run, "inactivity", {
          failure: {
            kind: "native",
            message: "Antigravity stopped responding.",
          },
        });
      });
      if (record.failure || !record.failureRevision) {
        this.#reportTurnFailure(record, startedAt);
      }
      turn.begin(
        input.correlation,
        blocks,
        selection(record.config),
        startedAt,
      );
      this.#publish(record, startedAt);
      const finished =
        await (operation?.wait({ until: execution }) ?? execution);
      if (finished) {
        const result = expectObject(finished.raw);
        record.persisted = true;
        const stopReason = text(result.stopReason);
        settlement = {
          interrupted: stopReason === "cancelled",
          tokens: promptTokens(result.usage),
          failure: turnFailure(stopReason, turn.lastText()),
        };
      }
      return {
        correlation: input.correlation,
        message: input.correlation,
        state: "started" as const,
      };
    } catch (error) {
      if (run.startedAt === undefined && preparing.aborted) {
        throw new AdapterFailure(
          "aborted",
          "Prompt cancelled before dispatch",
          "rejected",
        );
      }
      const interrupted =
        error instanceof DOMException && error.name === "AbortError" ||
        signal.aborted && error === signal.reason;
      settlement = { interrupted, failed: !interrupted };
      if (isProviderAuthError(error)) this.#reportAuthUnavailable();
      throw nativeFailure(error, run.startedAt !== undefined);
    } finally {
      if (record.pending === run) record.pending = undefined;
      if (record.opening === run) record.opening = undefined;
      if (record.activeRun === run) {
        if (this.#stream === stream && !this.#life?.signal.aborted) {
          this.#permissions.retire(id);
          this.#finishRun(record, settlement);
        } else {
          record.activeRun = undefined;
          record.turn = undefined;
        }
      }
      run.settle();
    }
  }

  #finishRun(record: SessionState, settlement: RunSettlement, idle = false) {
    const run = record.activeRun, turn = record.turn;
    if (!run?.dispatched || !turn) return;
    const endedAt = this.#now();
    const { failure, failed, interrupted } = settlement;
    run.settle();
    if (failure) this.#reportTurnFailure(record, endedAt, failure);
    record.lastTerminal = {
      at: endedAt,
      runID: run.id,
      outcome: failure || failed
        ? "failed"
        : interrupted
        ? "interrupted"
        : "succeeded",
    };
    record.activeRun = undefined;
    record.turn = undefined;
    const lastOrder = turn.messages.at(-1)?.sourceOrder;
    if (lastOrder !== undefined) {
      // History read during this turn may already include its messages.
      record.historyCount = Math.max(record.historyCount ?? 0, lastOrder + 1);
    }
    const ended = turn.end(endedAt, {
      ...settlement,
      failure: failure && { kind: failure.kind, message: failure.message },
    });
    this.#publish(record, endedAt, idle, { emit: !ended, live: !ended });
  }

  #timeoutRun(
    record: SessionState,
    run: TurnRun,
    reason: string,
    settlement: RunSettlement,
  ) {
    if (record.activeRun !== run) return;
    run.retire();
    this.#finishRun(record, settlement, true);
    void this.#link?.recycle(reason);
  }

  #finishContinuation(
    record: SessionState,
    run: TurnRun,
    interrupted: boolean,
  ) {
    if (record.activeRun !== run) return;
    run.retire();
    this.#permissions.retire(record.value.id);
    this.#finishRun(record, { interrupted });
  }

  #stoppable(record?: SessionState) {
    return record?.activeRun ?? record?.pending ?? record?.opening;
  }

  async #abort(id: SessionID, { operation, signal }: Call) {
    const peer = this.#active(), sessionId = ids.decode(id);
    const record = this.#records.get(id);
    const run = this.#stoppable(record);
    if (!run) return {};
    await operation?.beforeEffect();
    signal.throwIfAborted();
    if (
      !record || this.#link?.peer !== peer ||
      this.#stoppable(record) !== run || !run.cancel()
    ) {
      return {};
    }
    run.watchCancel(() => {
      if (run.continuation) this.#finishContinuation(record, run, true);
      else {
        this.#timeoutRun(record, run, "cancel-timeout", { interrupted: true });
      }
    });
    await Promise.race([
      peer.notify("session/cancel", { sessionId }),
      run.retired,
    ]);
    if (record.activeRun === run) this.#permissions.retire(id);
    return {};
  }

  #reportTurnFailure(record: SessionState, at: number, failure?: TurnFailure) {
    const revision = this.#failureRevision = nextRevision(
      this.#failureRevision,
      at,
    );
    const fact = failureState(revision, failure);
    record.failureRevision = revision;
    record.failure = failure ? fact : undefined;
    if (this.#stream) {
      this.context.report.transcript({
        stream: this.#stream,
        session: record.value.id,
        state: { failure: fact },
      });
    }
  }

  #currentFailure(record: SessionState): SessionFailureFact | undefined {
    return record.failure ??
      (record.failureRevision
        ? failureState(record.failureRevision)
        : undefined);
  }

  #publish(
    record: SessionState,
    liveAt?: number,
    idle = false,
    terminal: { emit: boolean; live?: boolean } = { emit: true, live: false },
  ) {
    const stream = this.#stream, session = record.value.id;
    if (!stream) return;
    if (liveAt !== undefined) {
      record.value.updated = Math.max(record.value.updated ?? 0, liveAt);
    }
    const run = record.activeRun;
    const cause = run || idle
      ? undefined
      : record.failure?.observations[0]?.message;
    this.context.report.sessions({
      stream,
      upsert: [{
        ...record.value,
        failure: this.#currentFailure(record),
        activity: acpActivityFact({
          session,
          state: run ? "busy" : cause === undefined ? "idle" : "ended",
          ...(cause === undefined ? {} : { cause, outcome: "error" }),
          title: record.value.title,
          runID: run?.id,
          startedAt: run?.startedAt,
          terminal: run || !terminal.emit ? undefined : record.lastTerminal,
          live: terminal.live ?? false,
        }),
        activityAuthority: "current",
      }],
    });
    if (record.permissionsStream !== stream) {
      record.permissionsStream = stream;
      this.context.report.requests({
        stream,
        session,
        complete: {
          kind: "permission",
          ids: this.#permissions.ids(session),
          authority: "current",
        },
      });
    }
  }

  #update(raw: unknown) {
    const params = expectObject(raw);
    const id = ids.encode(expectText(params.sessionId));
    const record = this.#records.get(id), update = expectObject(params.update);
    if (!record) return;
    if (update.sessionUpdate === "config_option_update") {
      if (!Array.isArray(update.configOptions)) {
        throw new Error("Invalid ACP configuration update");
      }
      if (record.resuming) {
        record.resumeCatalog = update;
        return;
      }
      this.#setCatalog(record, update);
      if (record.loaded === this.#link?.peer) void this.#saveSelection(record);
    } else if (update.sessionUpdate === "session_info_update") {
      const title = text(update.title);
      if (title) record.value.title = title;
      const at = Date.parse(text(update.updatedAt) ?? "");
      if (Number.isFinite(at)) {
        record.value.updated = Math.max(record.value.updated ?? 0, at);
      }
      this.#publish(record);
    } else if (this.#live(record)) {
      if (
        update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk" ||
        update.sessionUpdate === "tool_call"
      ) this.#openContinuation(record);
      if (
        record.activeRun?.continuation &&
        update.sessionUpdate === "tool_call_update" &&
        !record.turn?.acceptsToolUpdate(text(update.toolCallId) ?? "")
      ) return;
      record.turn?.update(update, selection(record.config), this.#now());
    }
    record.activeRun?.update(update, record.turn);
  }

  #live(record: SessionState) {
    const peer = this.#link?.peer;
    return !!peer && (record.loaded === peer || record.resuming === peer);
  }

  #openContinuation(record: SessionState) {
    const stream = this.#stream;
    if (!stream || record.pending || record.activeRun || !this.#live(record)) {
      return;
    }
    const id = record.value.id, at = this.#now();
    const run = new TurnRun(
      `acp:cont:${++this.#count}:${crypto.randomUUID()}`,
      this.timing,
      true,
    );
    run.dispatch(at);
    record.activeRun = run;
    const turn = record.turn = new Transcript(
      id,
      this.context.report,
      stream,
      () => record.value.title,
      record.historyCount,
    );
    turn.open(run.id, at);
    if (record.failure || !record.failureRevision) {
      this.#reportTurnFailure(record, at);
    }
    run.watchInactivity(() => this.#finishContinuation(record, run, false));
    this.#publish(record, at);
  }

  #ask(raw: unknown) {
    const params = expectObject(raw),
      id = ids.encode(expectText(params.sessionId));
    const record = this.#records.get(id), stream = this.#stream;
    if (
      !record || !stream ||
      (!record.turn && (record.pending || !this.#live(record)))
    ) return Promise.resolve(permissionResponse());
    const callID = text(object(params.toolCall)?.toolCallId);
    const request = permissionRequest(
      `${this.#generation}:${++this.#count}`,
      raw,
      this.#now(),
      callID ? record.turn?.tool(callID) : undefined,
    );
    this.#openContinuation(record);
    const run = record.activeRun;
    run?.approval(1);
    return this.#permissions.ask(stream, id, request).finally(() =>
      run?.approval(-1)
    );
  }
}

export const registration = {
  core: 1,
  kind: "antigravity-acp",
  displayName: "Antigravity",
  description:
    "Starts an Antigravity agent in containers where it is installed.",
  sessionCodes: { mint: "agyv1", accept: ["agyv1"] },
  check: checkDependencies,
  create: function create(context: Context): Adapter {
    return new AntigravityAdapter(context);
  },
} satisfies Registration;
