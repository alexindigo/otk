// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  AdapterCapabilities,
  Call,
  Context,
  DirectoryCatalogDemandInput,
  DirectoryCatalogDemandResult,
  DirectoryCatalogRefreshResult,
  DirectoryCatalogWatchResult,
  EnvironmentView,
  MessageFact,
  MessagesListInput,
  PermissionReplyInput,
  PromptSendInput,
  Registration,
  RequestFact,
  RetireResult,
  SessionCreateInput,
  SessionFact,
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
  text,
} from "./acp.ts";
import { antigravitySessionID as ids } from "./ids.ts";
import {
  agentCatalog,
  type ConfigCatalog,
  configCatalog,
  configCatalogEqual,
  directoryAgentCatalog,
  mergeCliModels,
  mergeConfigCatalog,
  mergeVariantsByModel,
  modelCatalog,
  parseCliModels,
  parseConfigCatalog,
  resolveAcpSelection,
  selection,
  serializeConfigCatalog,
} from "./catalogs.ts";
import { nativeList, session, sessionPage } from "./sessions.ts";
import { permissionRequest, permissionResponse } from "./permissions.ts";
import {
  acpActivityFact,
  type AcpTerminal,
  promptBlocks,
  Transcript,
} from "./transcript.ts";
import { acpArgv, checkDependencies, modelsArgv } from "./profile.ts";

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
};
type Pending = {
  session: SessionID;
  request: RequestFact;
  response: PromiseWithResolvers<ReturnType<typeof permissionResponse>>;
};

const CATALOG_STORAGE_KEY = "catalogs.directory.config";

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
  readonly #permissions = new Map<string, Pending>();
  #generation = crypto.randomUUID();
  #count = 0;
  #stream?: StreamID;
  #peer?: AcpPeer;
  #native?: ReturnType<typeof agentCapabilities>;
  #life?: AbortController;
  #environment?: EnvironmentView;
  #models = false;
  #agents = false;
  #cachedConfig?: ConfigCatalog;
  #cachedLoaded = false;
  #cachedLoad?: Promise<void>;
  #cliModelsRun?: {
    controller: AbortController;
    signal: AbortSignal;
    done: Promise<void>;
  };
  #availability: "connecting" | "connected" | "auth-unavailable" = "connecting";
  #bootstrapped = false;

  constructor(readonly context: Context, readonly requestms = 15000) {}

  readonly sessions: Adapter["sessions"] = {
    identities: (input, call) => this.#identities(input.ids, call.signal),
    get: async ({ id }, call) => {
      const { value, config } = await this.#record(id, call.signal);
      return { session: { ...value, selection: selection(config) } };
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
        list: ({ id }, call) => {
          ids.decode(id);
          call.signal.throwIfAborted();
          return Promise.resolve({
            items: [...this.#permissions.values()].filter(
              function scoped(pending) {
                return pending.session === id;
              },
            ).map(function request(pending) {
              return pending.request;
            }),
          });
        },
        reply: (input, call) => this.#replyPermission(input, call),
      },
      "catalogs.directory": {
        watch: (_input, call) => this.#watchDirectoryCatalog(call.signal),
        demand: (input, call) =>
          this.#demandDirectoryCatalog(input, call.signal),
        refresh: (_input, call) => this.#refreshDirectoryCatalog(call.signal),
      },
      "catalogs.session": {
        models: this.#models
          ? async ({ id }, call) =>
            modelCatalog((await this.#record(id, call.signal)).config)
          : undefined,
        agents: this.#agents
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
      await this.#ensureCachedCatalog(call.signal);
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
    if (signedIn) void this.#fetchCliModels();
  }

  #reportAuthUnavailable() {
    if (this.#availability === "auth-unavailable") return;
    this.#availability = "auth-unavailable";
    this.#cliModelsRun?.controller.abort();
    this.context.report.status({
      state: "unavailable",
      problem: PROVIDER_AUTH_PROBLEM,
      changed: ["catalogs.directory"],
    });
  }

  #disconnect(life: AbortController) {
    if (this.#life !== life || life.signal.aborted) return;
    this.#retirePermissions();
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
    const cliModelsRun = this.#cliModelsRun;
    this.#life = undefined;
    this.#peer = undefined;
    this.#native = undefined;
    this.#availability = "connecting";
    this.#bootstrapped = false;
    this.#retirePermissions();
    if (this.#stream) this.context.report.close({ stream: this.#stream });
    this.#stream = undefined;
    this.#environment = undefined;
    this.#records.clear();
    this.#held.clear();
    this.#snapshotted.clear();
    this.#cachedConfig = undefined;
    this.#cachedLoaded = false;
    this.#cachedLoad = undefined;
    this.#cliModelsRun = undefined;
    this.#generation = crypto.randomUUID();
    life?.abort();
    await Promise.all([peer?.close(), cliModelsRun?.done]);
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

  #signal(signal?: AbortSignal, finite = true) {
    const sources = [
      this.#life?.signal,
      signal,
      finite ? AbortSignal.timeout(this.requestms) : undefined,
    ].filter(function present(value): value is AbortSignal {
      return value !== undefined;
    });
    return AbortSignal.any(sources);
  }

  async #read(
    peer: AcpPeer,
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ) {
    try {
      const result = await peer.call(method, params, this.#signal(signal));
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

  #list(directory?: string, signal?: AbortSignal) {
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
    try {
      for await (const value of this.#list(undefined, signal)) {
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
    try {
      for await (const value of this.#list(undefined, signal)) {
        if (value.id !== id) continue;
        const prior = this.#records.get(id);
        if (prior) return prior;
        const record: SessionState = { value, persisted: true };
        this.#records.set(id, record);
        return record;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (isProviderAuthError(error)) this.#reportAuthUnavailable();
      throw error;
    }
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
          this.#signal(signal),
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
    };
    this.#records.set(value.id, record);
    this.#observeConfig(config);
    this.#publish(record);
    return { session: { ...value, selection: selection(config) } };
  }

  async #ensureCachedCatalog(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.#cachedLoaded) return;
    const storage = this.context.storage;
    if (!storage) {
      this.#cachedLoaded = true;
      return;
    }
    if (!this.#cachedLoad) {
      const life = this.#life;
      const run = storage.get(
        { key: CATALOG_STORAGE_KEY },
        { signal: this.#signal(signal) },
      ).then((result) => {
        if (this.#life !== life) return;
        const parsed = parseConfigCatalog(result.value);
        if (parsed) {
          this.#cachedConfig = mergeConfigCatalog(parsed, this.#cachedConfig);
        }
        this.#cachedLoaded = true;
      }, (error) => {
        if (this.#life !== life) return;
        this.context.log({
          text: `ACP directory catalog storage read failed: ${String(error)}`,
        });
        this.#cachedLoaded = true;
      }).finally(() => {
        if (this.#cachedLoad === run) this.#cachedLoad = undefined;
      });
      this.#cachedLoad = run;
    }
    await this.#cachedLoad;
    signal?.throwIfAborted();
  }

  #observeConfig(catalog: ConfigCatalog) {
    this.#catalogs(catalog);
    if (!catalog.model && !catalog.mode && !catalog.thoughtLevel) return;
    const merged = mergeConfigCatalog(this.#cachedConfig, catalog);
    if (configCatalogEqual(this.#cachedConfig, merged)) return;
    this.#cachedConfig = merged;
    const storage = this.context.storage;
    if (storage) {
      void storage.put(
        { key: CATALOG_STORAGE_KEY, value: serializeConfigCatalog(merged) },
        { signal: this.#signal(undefined) },
      ).catch((error) => {
        this.context.log({
          text: `ACP directory catalog storage write failed: ${String(error)}`,
        });
      });
    }
    this.context.report.status({ changed: ["catalogs.directory"] });
  }

  async #fetchCliModels(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const { home, process } = this.#environment?.facets ?? {};
    if (this.#availability !== "connected" || !home || !process) return;

    let run = this.#cliModelsRun;
    if (!run) {
      const controller = new AbortController();
      const source = signal
        ? AbortSignal.any([controller.signal, signal])
        : controller.signal;
      const call = { signal: this.#signal(source, false) };
      const done = Promise.resolve().then(async () => {
        const { handle } = await process.run(
          { argv: modelsArgv(home.path) },
          call,
        );
        const { stdout, stderr } = await process.output({ handle }, call);
        const [output] = await Promise.all([
          new Response(stdout).text(),
          stderr.pipeTo(new WritableStream()),
        ]);
        call.signal.throwIfAborted();
        // The process facet has no exit code. The helper writes only on success.
        const catalog = parseCliModels(output);
        if (catalog) {
          this.#observeConfig(mergeCliModels(this.#cachedConfig, catalog));
        }
      }).catch(() => {
        if (!call.signal.aborted) {
          this.context.log({ text: "Could not read Antigravity CLI models." });
        }
      }).finally(() => {
        if (this.#cliModelsRun?.done === done) this.#cliModelsRun = undefined;
      });
      run = this.#cliModelsRun = { controller, signal: call.signal, done };
    }

    // A caller joining existing work can leave without cancelling the owner.
    if (signal) {
      const cancelled = Promise.withResolvers<never>();
      const cancel = () => cancelled.reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        await Promise.race([run.done, cancelled.promise]);
        signal.throwIfAborted();
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    } else {
      await run.done;
    }
    if (run.signal.aborted) await this.#fetchCliModels(signal);
  }

  async #watchDirectoryCatalog(
    signal: AbortSignal,
  ): Promise<DirectoryCatalogWatchResult> {
    signal.throwIfAborted();
    await this.#ensureCachedCatalog(signal);
    signal.throwIfAborted();
    if (this.#availability !== "connected") {
      return {
        paths: { style: "posix" },
        values: {
          models: { state: "unavailable" },
          agents: { state: "unavailable" },
        },
      };
    }
    if (!this.#cachedConfig?.model?.values.length) void this.#fetchCliModels();
    return {
      paths: { style: "posix" },
      values: {
        models: { state: "ready", value: modelCatalog(this.#cachedConfig) },
        agents: {
          state: "ready",
          value: directoryAgentCatalog(this.#cachedConfig),
        },
      },
    };
  }

  async #demandDirectoryCatalog(
    input: DirectoryCatalogDemandInput,
    signal: AbortSignal,
  ): Promise<DirectoryCatalogDemandResult> {
    signal.throwIfAborted();
    if (input.intent !== "warm" && input.intent !== "consumer") return {};
    await this.#ensureCachedCatalog(signal);
    if (!this.#cachedConfig?.model?.values.length) {
      if (input.intent === "consumer") await this.#fetchCliModels(signal);
      else void this.#fetchCliModels();
    }
    return {};
  }

  async #refreshDirectoryCatalog(
    signal: AbortSignal,
  ): Promise<DirectoryCatalogRefreshResult> {
    signal.throwIfAborted();
    await this.#ensureCachedCatalog(signal);
    await this.#fetchCliModels(signal);
    return {};
  }

  #catalogs(catalog: ConfigCatalog) {
    const models = this.#models || !!catalog.model,
      agents = this.#agents || !!catalog.mode;
    if (models === this.#models && agents === this.#agents) return;
    this.#models = models;
    this.#agents = agents;
    this.context.report.status({
      capabilities: [
        "sessions.create",
        "sessions.live.hold",
        "sessions.live.release",
        "prompt.send",
        "prompt.abort",
        "permissions.list",
        "permissions.reply",
        "catalogs.directory.watch",
        "catalogs.directory.demand",
        "catalogs.directory.refresh",
        ...(models ? ["catalogs.session.models"] : []),
        ...(agents ? ["catalogs.session.agents"] : []),
      ],
    });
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
    this.#observeConfig(next);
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
      interrupted = result.stopReason === "cancelled";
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
        this.#retirePermissions(id);
        const endedAt = this.#now();
        const activeRun = record.activeRun;
        if (activeRun) {
          record.lastTerminal = {
            at: endedAt,
            runID: activeRun.id,
            outcome: interrupted
              ? "interrupted"
              : failed
              ? "failed"
              : "succeeded",
          };
          record.activeRun = undefined;
        }
        turn.end(endedAt, interrupted, failed);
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
    this.#retirePermissions(id);
    return {};
  }

  #publish(record: SessionState, liveAt?: number) {
    const stream = this.#stream, session = record.value.id;
    if (!stream) return;
    if (liveAt !== undefined) {
      record.value.updated = Math.max(record.value.updated ?? 0, liveAt);
    }
    const run = record.activeRun;
    this.context.report.sessions({
      stream,
      upsert: [{
        ...record.value,
        activity: acpActivityFact({
          session,
          state: run ? "busy" : "idle",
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
    const record = this.#records.get(id), update = object(params.update);
    if (!record || !update) return;
    if (update.sessionUpdate === "config_option_update") {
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
    const request = permissionRequest(
      `${this.#generation}:${++this.#count}`,
      raw,
      this.#now(),
    );
    const response = Promise.withResolvers<
      ReturnType<typeof permissionResponse>
    >();
    this.#permissions.set(request.id, { request, response, session: id });
    this.context.report.requests({ stream, session: id, upsert: [request] });
    return response.promise;
  }

  async #replyPermission(input: PermissionReplyInput, { operation }: Call) {
    const pending = this.#permissions.get(input.requestID);
    if (
      !pending?.request.options?.some((option) => option.id === input.optionId)
    ) {
      throw new AdapterFailure(
        "permission",
        "Permission option is no longer offered",
      );
    }
    await operation?.beforeEffect();
    if (this.#permissions.get(input.requestID) !== pending) {
      throw new AdapterFailure("permission", "Permission is no longer pending");
    }
    this.#finishPermission(pending, input.optionId);
    return {};
  }

  #finishPermission(pending: Pending, optionId?: string) {
    const { id } = pending.request;
    this.#permissions.delete(id);
    pending.response.resolve(permissionResponse(optionId));
    if (this.#stream) {
      this.context.report.requests({
        stream: this.#stream,
        session: pending.session,
        remove: [id],
      });
    }
  }

  #retirePermissions(session?: SessionID) {
    for (const pending of this.#permissions.values()) {
      if (!session || pending.session === session) {
        this.#finishPermission(pending);
      }
    }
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
          this.#signal(signal),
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
