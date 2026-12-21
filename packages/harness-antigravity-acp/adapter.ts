// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  AdapterCapabilities,
  Call,
  Context,
  EnvironmentView,
  MessageFact,
  MessagesListInput,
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
import { AcpError, AcpPeer } from "./rpc.ts";
import {
  AdapterFailure,
  agentCapabilities,
  expectObject,
  expectText,
  initialize,
  isProviderAuthError,
  isSessionNotFoundError,
  nativeFailure,
  object,
  PROVIDER_AUTH_PROBLEM,
  requestBudget,
  text,
} from "./acp.ts";
import { antigravitySessionID as ids } from "./ids.ts";
import {
  agentCatalog,
  type ConfigCatalog,
  configCatalog,
  mergeVariantsByModel,
  modelCatalog,
  resolveAcpSelection,
  selection,
} from "./catalogs.ts";
import { DirectoryCatalog } from "./directory-catalog.ts";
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

type SessionState = {
  value: SessionFact;
  config?: ConfigCatalog;
  loaded?: AcpPeer;
  turn?: Transcript;
  activeRun?: { id: string; startedAt: number };
  lastTerminal?: AcpTerminal;
  activating?: Promise<void>;
  snapshot?: Promise<void>;
  fresh?: boolean;
  persisted?: boolean;
  failure?: SessionFailureFact;
  failureRevision: number;
};

function userMessageText(message: MessageFact): string | undefined {
  let text = "";
  for (const part of message.parts) {
    if (part.kind === "text") text += part.text ?? "";
  }
  return text || undefined;
}

function isDuplicateSyntheticUser(
  replayed: MessageFact | undefined,
  live: MessageFact | undefined,
): boolean {
  if (
    replayed?.role !== "user" || live?.role !== "user" ||
    !/^acp:(?:\d+:user|user:.+)$/.test(replayed.id) ||
    replayed.parts.some((part) => part.kind !== "text")
  ) return false;
  const text = userMessageText(replayed);
  return text !== undefined && text === userMessageText(live);
}

export function mergeLiveTurnHistory(
  replayed: readonly MessageFact[],
  live: readonly MessageFact[],
): MessageFact[] {
  const history = isDuplicateSyntheticUser(replayed.at(-1), live[0])
    ? replayed.slice(0, -1)
    : replayed;
  const seen = new Set(history.map(function messageID(message) {
    return message.id;
  }));
  return [
    ...history,
    ...live.filter(function newMessage(message) {
      return !seen.has(message.id);
    }),
  ];
}

/** The agent speaks only ACP; publication is a one-way port. */
export class AntigravityAdapter implements Adapter {
  readonly #records = new Map<SessionID, SessionState>();
  readonly #held = new Set<SessionID>();
  readonly #snapshotted = new Set<SessionID>();
  readonly #permissions: PermissionQueue;
  readonly #directoryCatalog: DirectoryCatalog;
  #generation = crypto.randomUUID();
  #count = 0;
  #stream?: StreamID;
  #peer?: AcpPeer;
  #native?: ReturnType<typeof agentCapabilities>;
  #life?: AbortController;
  #environment?: EnvironmentView;
  #availability: "connecting" | "connected" | "auth-unavailable" = "connecting";
  #bootstrapped = false;
  // Keep the publication watermark even when stop() clears session records.
  #failureRevision = 0;

  constructor(
    readonly context: Context,
    readonly requestms = 15_000,
    readonly coldms = 90_000,
  ) {
    this.#permissions = new PermissionQueue(context, () => this.#stream);
    this.#directoryCatalog = new DirectoryCatalog(
      context,
      () => this.#life,
      () => this.#environment,
      () => this.#availability === "connected",
      (signal, finite) => this.#signal(signal, finite),
    );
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
    list: (input, call) => this.#listMessages(input, call.signal),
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
        watch: (_input, call) => this.#directoryCatalog.watch(call.signal),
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
            items: agentCatalog((await this.#record(id, call.signal)).config),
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
    const { report } = this.context;
    report.status({ state: "connecting" });
    try {
      const run = await this.#pipe(AbortSignal.any([life.signal, call.signal]));
      this.#stream = report.open({}).stream;
      const peer = this.#peer = new AcpPeer(run.stdout, run.stdin, {
        ...this.#peerDiagnostics(life.signal),
        notification: (method, params) => {
          if (
            this.#life === life && !life.signal.aborted &&
            method === "session/update"
          ) this.#update(params);
        },
        request: (method, params) => {
          if (
            this.#life !== life || life.signal.aborted ||
            method !== "session/request_permission"
          ) return Promise.reject(new AcpError(-32601));
          return this.#ask(params);
        },
      });
      this.#native = agentCapabilities(
        await this.#read(peer, "initialize", initialize, call.signal),
      );
      life.signal.throwIfAborted();
      await this.#directoryCatalog.ensureCached(call.signal);
      life.signal.throwIfAborted();
      if (this.#native.list) {
        try {
          await peer.call("session/list", {}, this.#signal(call.signal));
          life.signal.throwIfAborted();
          this.#reportConnected();
        } catch (probeError) {
          call.signal.throwIfAborted();
          life.signal.throwIfAborted();
          if (isProviderAuthError(probeError)) {
            this.#reportAuthUnavailable();
          } else {
            throw probeError;
          }
        }
      } else {
        this.#reportConnected();
      }
      void peer.done.then(() => this.#disconnect(life));
      return {};
    } catch (cause) {
      await this.stop();
      throw nativeFailure(cause, false);
    }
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

  #disconnect(life: AbortController) {
    if (this.#life !== life || life.signal.aborted) return;
    this.#permissions.retire();
    if (this.#stream) {
      for (const session of this.#records.keys()) {
        this.context.report.transcript({
          stream: this.#stream,
          session,
          invalid: {},
        });
      }
      this.context.report.close({ stream: this.#stream });
      this.#stream = undefined;
    }
    life.abort();
    this.#availability = "connecting";
    this.#bootstrapped = false;
    this.#generation = crypto.randomUUID();
    this.context.report.status({ state: "reconnecting" });
  }

  async stop(): Promise<StopResult> {
    const life = this.#life, peer = this.#peer;
    this.#life = undefined;
    this.#peer = undefined;
    this.#native = undefined;
    this.#availability = "connecting";
    this.#bootstrapped = false;
    this.#permissions.retire();
    if (this.#stream) this.context.report.close({ stream: this.#stream });
    this.#stream = undefined;
    this.#environment = undefined;
    this.#records.clear();
    this.#held.clear();
    this.#snapshotted.clear();
    const cliModelsDone = this.#directoryCatalog.reset();
    this.#generation = crypto.randomUUID();
    life?.abort();
    await Promise.all([peer?.close(), cliModelsDone]);
    return {};
  }

  retire(): Promise<RetireResult> {
    return this.stop();
  }

  #active() {
    if (!this.#peer || !this.#native || this.#life?.signal.aborted !== false) {
      throw new AdapterFailure(
        "native.unavailable",
        "ACP peer unavailable",
        "unavailable",
      );
    }
    return this.#peer;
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
      if (
        method !== "initialize" && this.#availability === "auth-unavailable"
      ) {
        this.#reportConnected();
      }
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (isProviderAuthError(error)) this.#reportAuthUnavailable();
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
      if (!ids.is(id)) continue;
      this.#held.add(id);
      const record = await this.#record(id, signal);
      this.#publish(record);
      await this.#ensureSnapshot(record, signal);
    }
  }

  async #record(id: SessionID, signal: AbortSignal): Promise<SessionState> {
    ids.decode(id);
    const known = this.#records.get(id);
    if (known) return known;
    const scan = { skipped: false };
    try {
      for await (const value of this.#list(undefined, signal, scan)) {
        if (value.id !== id) continue;
        const prior = this.#records.get(id);
        if (prior) return prior;
        const record: SessionState = {
          value,
          persisted: true,
          failureRevision: 0,
        };
        this.#records.set(id, record);
        return record;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (isProviderAuthError(error)) this.#reportAuthUnavailable();
      throw error;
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
    const peer = this.#active();
    await operation?.beforeEffect();
    let result: Record<string, unknown>;
    try {
      result = expectObject(
        await peer.call(
          "session/new",
          { cwd: directory, mcpServers: [] },
          this.#requestSignal("session/new", signal),
        ),
      );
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
    if (record.loaded === peer) return;
    if (!record.activating) {
      const method = this.#native?.resume ? "session/resume" : "session/load";
      if (method === "session/load" && !this.#native?.load) {
        throw new AdapterFailure(
          "unsupported",
          "ACP session reopening is unavailable",
        );
      }
      record.activating = this.#read(
        peer,
        method,
        this.#setup(record.value),
        signal,
      ).then((result) => {
        record.loaded = peer;
        this.#setCatalog(record, result);
      }).finally(() => record.activating = undefined);
    }
    await record.activating;
  }

  #setCatalog(record: SessionState, raw: unknown) {
    const parsed = configCatalog(raw);
    const variantsByModel = mergeVariantsByModel(
      record.config?.variantsByModel,
      parsed.variantsByModel,
    );
    const next: ConfigCatalog = {
      ...parsed,
      ...(variantsByModel ? { variantsByModel } : {}),
    };
    record.config = next;
    this.#directoryCatalog.observe(next);
    if (this.#stream) {
      this.context.report.transcript({
        stream: this.#stream,
        session: record.value.id,
        state: { selection: selection(next) },
      });
    }
  }

  async #applySelection(
    peer: AcpPeer,
    record: SessionState,
    input: PromptSendInput,
    signal: AbortSignal,
  ) {
    const plan = resolveAcpSelection(
      record.config,
      input.selection,
      input.selectionEdits,
    );
    const sessionId = this.#setup(record.value).sessionId;
    if (plan.mode) {
      const mode = record.config?.mode;
      if (!mode?.values.some((choice) => choice.id === plan.mode)) {
        throw new AdapterFailure("params", "That ACP selection is not offered");
      }
      if (plan.mode !== mode.selected) {
        this.#setCatalog(
          record,
          await this.#read(peer, "session/set_config_option", {
            sessionId,
            configId: mode.configId,
            value: plan.mode,
          }, signal),
        );
      }
    }
    if (plan.model) {
      const model = record.config?.model;
      if (!model?.values.some((choice) => choice.id === plan.model)) {
        throw new AdapterFailure("params", "That ACP selection is not offered");
      }
      if (plan.model !== model.selected) {
        this.#setCatalog(
          record,
          await this.#read(peer, "session/set_config_option", {
            sessionId,
            configId: model.configId,
            value: plan.model,
          }, signal),
        );
      }
    }
    if (plan.variant) {
      const thought = record.config?.thoughtLevel;
      const offered = thought?.values.some((choice) =>
        choice.id === plan.variant
      ) === true;
      if (!offered) {
        if (plan.explicitVariant) {
          throw new AdapterFailure(
            "params",
            "That ACP selection is not offered",
          );
        }
        return;
      }
      if (plan.variant !== thought!.selected) {
        this.#setCatalog(
          record,
          await this.#read(peer, "session/set_config_option", {
            sessionId,
            configId: thought!.configId,
            value: plan.variant,
          }, signal),
        );
        if (record.config?.thoughtLevel?.selected !== plan.variant) {
          throw new AdapterFailure(
            "params",
            "That ACP selection is not offered",
          );
        }
      }
    }
  }

  async #prompt(input: PromptSendInput, { signal, operation }: Call) {
    const peer = this.#active(), id = input.id;
    const record = await this.#record(id, signal);
    if (record.turn) {
      return {
        state: "blocked" as const,
        correlation: input.correlation,
        blocker: "native-busy" as const,
      };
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
    const turn = record.turn = new Transcript(
      id,
      this.context.report,
      this.#stream,
      () => record.value.title,
    );
    let dispatched = false, interrupted = false, failed = false;
    let tokens: MessageFact["tokens"];
    let failure: TurnFailure | undefined;
    try {
      await this.#ensureSnapshot(record, signal);
      await this.#activate(peer, record, signal);
      await operation?.beforeEffect();
      await this.#applySelection(peer, record, input, signal);
      dispatched = true;
      record.fresh = false;
      const startedAt = this.#now();
      record.activeRun = { id: input.correlation, startedAt };
      const pending = peer.call("session/prompt", {
        sessionId: ids.decode(id),
        prompt: blocks,
      }, this.#signal(undefined, false));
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
      const result = expectObject(
        await (operation?.wait({ until: pending }) ?? pending),
      );
      record.persisted = true;
      const stopReason = text(result.stopReason);
      interrupted = stopReason === "cancelled";
      tokens = promptTokens(result.usage);
      failure = turnFailure(stopReason, turn.lastText());
      return {
        correlation: input.correlation,
        message: input.correlation,
        state: "started" as const,
      };
    } catch (error) {
      interrupted =
        error instanceof DOMException && error.name === "AbortError" ||
        signal.aborted && error === signal.reason;
      failed = !interrupted;
      if (isProviderAuthError(error)) this.#reportAuthUnavailable();
      throw nativeFailure(error, dispatched);
    } finally {
      if (this.#peer === peer && !this.#life?.signal.aborted) {
        this.#permissions.retire(id);
        const endedAt = this.#now();
        if (failure) this.#reportTurnFailure(record, endedAt, failure);
        const activeRun = record.activeRun;
        if (activeRun) {
          record.lastTerminal = {
            at: endedAt,
            runID: activeRun.id,
            outcome: failure || failed
              ? "failed"
              : interrupted
              ? "interrupted"
              : "succeeded",
          };
          record.activeRun = undefined;
        }
        turn.end(endedAt, {
          interrupted,
          failed,
          tokens,
          ...(failure
            ? { failure: { kind: failure.kind, message: failure.message } }
            : {}),
        });
        this.#publish(record, activeRun && endedAt);
      }
      if (record.turn === turn) record.turn = undefined;
    }
  }

  async #abort(id: SessionID, { operation }: Call) {
    const peer = this.#active(), sessionId = ids.decode(id);
    if (!this.#records.get(id)?.turn) return {};
    await operation?.beforeEffect();
    await peer.notify("session/cancel", { sessionId });
    this.#permissions.retire(id);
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

  #publish(record: SessionState, liveAt?: number) {
    const stream = this.#stream, session = record.value.id;
    if (!stream) return;
    if (liveAt !== undefined) {
      record.value.updated = Math.max(record.value.updated ?? 0, liveAt);
    }
    const run = record.activeRun;
    const cause = run ? undefined : record.failure?.observations[0]?.message;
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
          terminal: run ? undefined : record.lastTerminal,
        }),
        activityAuthority: "current",
      }],
    });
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
      this.#setCatalog(record, update);
    } else if (update.sessionUpdate === "session_info_update") {
      const title = text(update.title);
      if (title) record.value.title = title;
      const at = Date.parse(text(update.updatedAt) ?? "");
      if (Number.isFinite(at)) {
        record.value.updated = Math.max(record.value.updated ?? 0, at);
      }
      this.#publish(record);
    } else if (record.loaded) {
      record.turn?.update(update, selection(record.config), this.#now());
    }
  }

  #ask(raw: unknown) {
    const params = expectObject(raw),
      id = ids.encode(expectText(params.sessionId));
    const record = this.#records.get(id), stream = this.#stream;
    if (!record?.turn || !stream) return Promise.resolve(permissionResponse());
    const callID = text(object(params.toolCall)?.toolCallId);
    const request = permissionRequest(
      `${this.#generation}:${++this.#count}`,
      raw,
      this.#now(),
      callID ? record.turn.tool(callID) : undefined,
    );
    return this.#permissions.ask(stream, id, request);
  }

  async #ensureSnapshot(record: SessionState, signal: AbortSignal) {
    const { id } = record.value, stream = this.#stream;
    if (!stream || this.#snapshotted.has(id) || !this.#native?.load) return;
    record.snapshot ??= this.#history(record, signal).then((messages) => {
      if (this.#stream !== stream) return;
      this.context.report.transcript({
        stream,
        session: id,
        snapshot: { messages, complete: true },
      });
      this.#snapshotted.add(id);
    }).finally(() => record.snapshot = undefined);
    await record.snapshot;
  }

  async #listMessages({ id, before }: MessagesListInput, signal: AbortSignal) {
    this.#active();
    const messages = await this.#history(
      await this.#record(id, signal),
      signal,
    );
    const end = before === undefined ? messages.length : Number(before);
    if (!Number.isSafeInteger(end) || end < 0 || end > messages.length) {
      throw new AdapterFailure("params", "Invalid ACP history cursor");
    }
    const start = Math.max(0, end - 10);
    return {
      items: messages.slice(start, end),
      older: start ? String(start) : undefined,
    };
  }

  async #history(
    record: SessionState,
    signal: AbortSignal,
  ): Promise<MessageFact[]> {
    signal.throwIfAborted();
    if (record.turn && !record.persisted) return record.turn.snapshot();
    if (!this.#native?.load) {
      throw new AdapterFailure(
        "unsupported",
        "ACP history replay is unavailable",
      );
    }
    if (record.fresh && record.loaded === this.#peer) return [];
    const lifetime = new AbortController(),
      channel = this.#signal(AbortSignal.any([signal, lifetime.signal]), false);
    const generation = this.#generation;
    const id = record.value.id, native = ids.decode(id);
    const replay = new Transcript(id, this.context.report);
    const run = await this.#pipe(channel);
    const peer = new AcpPeer(run.stdout, run.stdin, {
      ...this.#peerDiagnostics(channel),
      notification(method, params) {
        const row = object(params);
        if (method === "session/update" && row?.sessionId === native) {
          replay.update(row.update, selection(record.config), 0);
        }
      },
      request() {
        return Promise.reject(new AcpError(-32601));
      },
    });
    try {
      agentCapabilities(
        await this.#read(peer, "initialize", initialize, signal),
      );
      let raw: unknown;
      try {
        raw = await peer.call(
          "session/load",
          this.#setup(record.value),
          this.#requestSignal("session/load", signal),
        );
        if (this.#availability === "auth-unavailable") this.#reportConnected();
      } catch (error) {
        signal.throwIfAborted();
        if (
          isSessionNotFoundError(error) &&
          record.loaded === this.#peer && !record.persisted
        ) {
          if (generation !== this.#generation) {
            throw new AdapterFailure(
              "native.unavailable",
              "ACP history changed generation",
              "unavailable",
            );
          }
          return [];
        }
        if (isProviderAuthError(error)) this.#reportAuthUnavailable();
        throw nativeFailure(error, false);
      }
      record.fresh = false;
      record.persisted = true;
      if (!record.config) this.#setCatalog(record, raw);
      replay.end();
      if (generation !== this.#generation) {
        throw new AdapterFailure(
          "native.unavailable",
          "ACP history changed generation",
          "unavailable",
        );
      }
      return record.turn
        ? mergeLiveTurnHistory(replay.messages, record.turn.snapshot())
        : replay.messages;
    } finally {
      lifetime.abort();
      await peer.close();
    }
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
