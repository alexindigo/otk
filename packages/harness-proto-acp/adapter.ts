// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AdapterCall,
  type AdapterContext,
  AdapterError,
  type AdapterEvent,
  type AdapterInstance,
  type AdapterRegistration,
  type AuthCapability,
  type AuthStatus,
  type CorrelationID,
  type DeliveryEvidence,
  type HookControlCapability,
  type HookDecision,
  type HookInvocation,
  type OptionCapability,
  type PartFact,
  type ReadCall,
  type ReplyReceipt,
  type RequestCapability,
  type RequestID,
  type RequestOffer,
  type RequestResponse,
  type SessionCapabilities,
  type SessionID,
  type SessionOption,
  type SessionStoreCapability,
  type SessionSummary,
  type TaskID,
  type TranscriptWatchCapability,
  type TurnCapability,
  type TurnID,
  type WatchID,
  type WorkspaceRef,
} from "@otk/adapter";
import {
  type ApprovalGate,
  approvalPayload,
  type ApprovalVerdict,
  createApprovalGate,
  createEventOutlet,
  createLocalLifetime,
  createStartHooks,
  effectFence,
  type EventOutlet,
  type HeldApproval,
  type HostFactory,
  hostForSettings,
  type LocalHost,
  type LocalLifetime,
  type ProcessSpawnInput,
  type StartHooks,
  verdictReason,
} from "@otk/harness-local";
import { parseJsonRecord } from "@otk/json";
import { AcpHistory } from "./history.ts";
import {
  allowOnceOption,
  denyOutcome,
  hookManifest,
  isQuestion,
} from "./hooks.ts";
import { promptBlocks, type TextBlock } from "./prompt.ts";
import {
  requiredText,
  type Row,
  rows,
  RpcError,
  type RpcHandlers,
  RpcPeer,
  text,
  unlessAborted,
} from "./rpc.ts";

const initialize = {
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  },
};
const authBanner = "Open the following link to authenticate the ACP server:";

const withEffect = effectFence(AdapterError);

function failure(
  category: AdapterError["category"],
  code: string,
  effect: AdapterError["effect"] = "none",
) {
  return new AdapterError({
    category,
    effect,
    code,
    message: code,
    retry: effect === "uncertain" ? "reconcile-first" : "never",
  });
}

function budget(signal: AbortSignal, milliseconds = 10000): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(milliseconds)]);
}

function binarySettings(settings: AdapterContext["settings"]) {
  return {
    command: text(settings.binary) ?? "agy",
    args: Array.isArray(settings.args) ? settings.args.map(requiredText) : [],
  };
}

async function privateProfile(
  host: LocalHost,
  identity: string,
  signal: AbortSignal,
) {
  const home = `${host.home}/acp-${encodeURIComponent(identity)}`;
  const path = (await host.process.env("PATH", signal)).value;
  const tmp = (await host.process.env("TMPDIR", signal)).value ??
    `${home}/tmp`;
  const env = {
    PATH: path ?? "/usr/bin:/bin",
    HOME: home,
    GEMINI_HOME: `${home}/.gemini`,
    XDG_CONFIG_HOME: `${home}/config`,
    XDG_DATA_HOME: `${home}/data`,
    XDG_CACHE_HOME: `${home}/cache`,
    XDG_STATE_HOME: `${home}/state`,
    XDG_RUNTIME_DIR: `${home}/runtime`,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    LANG: "C.UTF-8",
    TERM: "dumb",
    TMPDIR: tmp,
  };
  for (const directory of [home, env.GEMINI_HOME, env.XDG_RUNTIME_DIR]) {
    await host.files.mkdir(directory, { recursive: true }, signal);
  }
  if (tmp === `${home}/tmp`) {
    await host.files.mkdir(tmp, { recursive: true }, signal);
  }
  return { env, envMode: "replace" as const };
}

function startupCapabilities(value: Row) {
  if (value.protocolVersion !== initialize.protocolVersion) {
    throw failure("unsupported", "acp-version-mismatch");
  }
  const caps = parseJsonRecord(value.agentCapabilities);
  const sessions = parseJsonRecord(caps.sessionCapabilities);
  return {
    version: text(parseJsonRecord(value.agentInfo).version),
    list: !!sessions.list,
    load: caps.loadSession === true,
    resume: !!sessions.resume,
  };
}

type OptionValues = NonNullable<SessionSummary["activeOptions"]>;

export interface NativeOption extends SessionOption {
  readonly nativeID: string;
}

function optionChoices(input: unknown): { id: string; label: string }[] {
  return rows(input).flatMap((row) => {
    const value = row.value;
    if (typeof value === "string") {
      return [{ id: value, label: text(row.name) ?? value }];
    }
    return optionChoices(row.options);
  });
}

/** Maps native ACP `configOptions` to session options; undefined when absent. */
export function optionsOf(result: Row): readonly NativeOption[] | undefined {
  if (!Array.isArray(result.configOptions)) return;
  return rows(result.configOptions).flatMap((option) => {
    const nativeID = text(option.id);
    const value = option.currentValue;
    if (
      !nativeID || (typeof value !== "string" && typeof value !== "boolean")
    ) return [];
    const key = text(option.category) ?? nativeID;
    return [{
      key,
      nativeID,
      label: text(option.name) ?? key,
      ...(typeof value === "boolean"
        ? { kind: "boolean", value }
        : { kind: "select", value, choices: optionChoices(option.options) }),
    }];
  });
}

/** Whether `value` is one the option offers (a listed choice, or a boolean). */
export function acceptsOptionValue(
  option: SessionOption,
  value: string | boolean,
): boolean {
  if (option.kind === "boolean") return typeof value === "boolean";
  return option.choices?.some((choice) => choice.id === value) ?? false;
}

/** The current value of every session option, keyed as `options.set` takes them. */
export function activeOptionsOf(
  options: readonly SessionOption[],
): OptionValues | undefined {
  const values = options.flatMap((option) =>
    option.value === undefined ? [] : [[option.key, option.value] as const]
  );
  return values.length ? Object.fromEntries(values) : undefined;
}

function timestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** The values the session now reports for the changed options. */
export function appliedOptions(
  options: readonly SessionOption[],
  changes: OptionValues,
): OptionValues {
  return Object.fromEntries(
    Object.entries(activeOptionsOf(options) ?? {}).filter(([key]) =>
      key in changes
    ),
  );
}

type Outcome = "completed" | "interrupted" | "failed" | "refused";
type TurnAdmission = Awaited<ReturnType<TurnCapability["send"]>> & {
  readonly turnID: TurnID;
};

/** An admitted prompt and how far its turn got. */
interface Delivery {
  readonly admission: TurnAdmission;
  readonly status: DeliveryEvidence["status"];
}

/** `DeliveryEvidence` has no interrupted status; `turn.ended` carries it. */
export function endedStatus(outcome: Outcome): DeliveryEvidence["status"] {
  return outcome === "completed" ? "completed" : "failed";
}

interface LiveTurn {
  readonly correlation: CorrelationID;
  readonly blocks: readonly TextBlock[];
  readonly admission: TurnAdmission;
  readonly settled: PromiseWithResolvers<Outcome>;
  readonly accepted: PromiseWithResolvers<void>;
  readonly openTasks: Set<TaskID>;
  /** Tool calls whose start or end the hooks were told about. */
  readonly toldTools: {
    readonly before: Set<TaskID>;
    readonly after: Set<TaskID>;
  };
  writeAttempted: boolean;
  cancelRequested: boolean;
  published: boolean;
}

interface Session {
  readonly id: SessionID;
  readonly cwd: string;
  history: AcpHistory;
  readonly deliveries: Map<CorrelationID, Delivery>;
  readonly rejected: Set<CorrelationID>;
  generation: number;
  title?: string;
  updatedAt?: number;
  options: readonly NativeOption[];
  loaded?: string;
  loading?: Promise<void>;
  hydrating?: Promise<void>;
  hydrated: boolean;
  turn?: LiveTurn;
  fresh: boolean;
  /** Whether this start told the hooks that the session is live. */
  announced: boolean;
}

interface Runtime {
  readonly id: string;
  readonly peer: RpcPeer;
  caps?: ReturnType<typeof startupCapabilities>;
}

/** What this adapter does, reported by every start. */
const capabilities: SessionCapabilities = {
  watchTranscript: true,
  send: true,
  deliveryModes: ["send"],
  abort: true,
  createSession: true,
  requests: true,
  options: true,
  auth: true,
};

interface Start {
  readonly startToken: string;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly outlet: EventOutlet<AdapterEvent>;
  readonly hooks: StartHooks<HookInvocation, HookDecision>;
  readonly gate: ApprovalGate<
    ApprovalOffer,
    Omit<HookInvocation, "hook" | "startToken">
  >;
  /** Owns every child process of this start; closed by stop(). */
  local?: LocalLifetime;
  runtime?: Runtime;
  process?: ProcessSpawnInput;
  opening?: Promise<Runtime>;
  recycling?: Promise<void>;
}

type ApprovalOffer = Extract<RequestOffer, { readonly kind: "approval" }>;
/** How a request ended; "hook" when OTK's hook decided it. */
type Resolution = "reply" | "hook" | "cancelled" | "expired" | "lost";

/** ACP permission option kinds end in how long the answer lasts. */
function choiceScope(kind: unknown): "once" | "always" | undefined {
  const value = text(kind);
  if (value?.endsWith("_once")) return "once";
  if (value?.endsWith("_always")) return "always";
}

export function approvalOffer(
  params: Row,
  owner: Pick<ApprovalOffer, "id" | "sessionID" | "turnID" | "runtimeID">,
): ApprovalOffer {
  const tool = parseJsonRecord(params.toolCall);
  return {
    ...owner,
    kind: "approval",
    title: text(tool.title) ?? "Tool",
    // ACP leaves the kind of a tool out when it is "other".
    action: text(tool.kind) ?? "other",
    detail: tool.rawInput,
    choices: rows(params.options).flatMap((option) => {
      const id = text(option.optionId);
      return id
        ? [{
          id,
          label: text(option.name) ?? id,
          scope: choiceScope(option.kind),
        }]
        : [];
    }),
    automation: isQuestion(params) ? "human-only" : "allowed",
    lifetime: "callback",
  };
}

/** ACP outcome, or undefined when the response does not fit the approval. */
export function approvalOutcome(
  offer: ApprovalOffer,
  response: RequestResponse,
): Row | undefined {
  if (response.kind === "dismiss") return { outcome: "cancelled" };
  if (
    response.kind === "approval" &&
    offer.choices.some((choice) => choice.id === response.choiceID)
  ) return { outcome: "selected", optionId: response.choiceID };
}

/** ACP outcomes carry no text, so the receipt says when some was left out. */
export function acceptedReceipt(response: RequestResponse): ReplyReceipt {
  const undelivered = response.kind === "approval"
    ? response.note
    : response.kind === "dismiss"
    ? response.reason
    : undefined;
  return undelivered
    ? { status: "accepted", reason: "acp-reply-text-not-delivered" }
    : { status: "accepted" };
}

/** The outcome that carries out what a hook decided about a request. */
export function verdictOutcome(
  params: Row,
  verdict: Exclude<ApprovalVerdict, { readonly action: "ask" }>,
): Row {
  return verdict.action === "allow"
    ? { outcome: "selected", optionId: verdict.choiceID }
    : denyOutcome(params);
}

interface PendingApproval {
  readonly offer: ApprovalOffer;
  readonly respond: (result: Row) => Promise<void>;
}

function cancellationResult(result: Row): Outcome {
  switch (result.stopReason) {
    case "cancelled":
      return "interrupted";
    case "refusal":
      return "refused";
    default:
      return "completed";
  }
}

async function cancellationDeadline(
  turn: LiveTurn,
  milliseconds: number,
  write: () => Promise<void>,
): Promise<Outcome | "wedged"> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<"wedged">((resolve) =>
      deadline = setTimeout(() => resolve("wedged"), milliseconds)
    );
    return await Promise.race([
      turn.settled.promise,
      timeout,
      write().then(() => turn.settled.promise),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

class AntigravityAdapter implements AdapterInstance {
  #start?: Start;
  #stopping?: Promise<void>;
  #auth: AuthStatus = { state: "unknown" };
  readonly #sessions = new Map<SessionID, Session>();
  readonly #offers = new Map<RequestID, PendingApproval>();
  /** The callbacks of requests that OTK's hook has not decided yet. */
  readonly #held = new Map<RequestID, PendingApproval["respond"]>();
  readonly #reserved = new Set<RequestID>();
  /** Requests of this start that ended, for replies that arrive too late. */
  readonly #closed = new Map<
    RequestID,
    { readonly sessionID: SessionID; readonly receipt: ReplyReceipt }
  >();
  readonly #replies = new Map<string, Promise<ReplyReceipt>>();
  readonly #created = new Map<string, Promise<{ session: SessionSummary }>>();
  readonly #replays = new Set<Promise<AcpHistory>>();
  #sessionGeneration = 0;

  constructor(
    readonly context: AdapterContext,
    readonly hostFor: HostFactory,
  ) {}

  #emit(event: AdapterEvent) {
    this.#start?.outlet.emit(event);
  }

  #runningStart(call: ReadCall): Start {
    const start = this.#start;
    if (
      !start || start.signal.aborted ||
      call.startToken !== start.startToken || call.signal.aborted
    ) {
      throw failure("aborted", "inactive-acp-start");
    }
    return start;
  }

  #active(call: ReadCall): { start: Start; runtime: Runtime } {
    const start = this.#runningStart(call);
    if (!start.runtime?.caps || start.recycling) {
      throw failure("unavailable", "acp-not-connected");
    }
    return { start, runtime: start.runtime };
  }

  #requireRuntime(start: Start, runtime: Runtime, call: ReadCall) {
    const current = this.#active(call);
    if (current.start !== start || current.runtime !== runtime) {
      throw failure("unavailable", "acp-runtime-changed");
    }
  }

  async #process(start: Start): Promise<ProcessSpawnInput> {
    const { host } = start.local!;
    const { command, args } = binarySettings(this.context.settings);
    const found = await host.process.which(command, start.signal);
    if (!found.path) throw failure("unavailable", "acp-executable-missing");
    const profile = await privateProfile(
      host,
      this.context.instanceID,
      start.signal,
    );
    return {
      command: found.path,
      args: [...args, "acp"],
      cwd: text(this.context.settings.cwd) ?? host.home,
      ...profile,
    };
  }

  #signedOut(reason: string) {
    if (
      this.#auth.state === "unauthenticated" &&
      this.#auth.reason === "native-auth-banner"
    ) return;
    this.#auth = { state: "unauthenticated", reason };
    if (this.#start?.runtime?.caps) {
      this.#emit({ type: "auth.updated", status: this.#auth });
    }
  }

  async #launch(start: Start): Promise<Runtime> {
    const operation = (async () => {
      const pipe = await start.local!.host.process.pipe(
        start.process!,
        start.signal,
      );
      const runtimeID = crypto.randomUUID();
      const current = () =>
        this.#start === start && !start.signal.aborted &&
        start.runtime?.id === runtimeID;
      const peer = new RpcPeer(pipe, {
        notification: (method, params) => {
          if (current() && method === "session/update") {
            this.#update(runtimeID, params);
          }
        },
        request: (method, params, respond) =>
          current() && method === "session/request_permission" &&
          this.#offer(runtimeID, params, respond),
        stray: (line) => {
          if (current() && line.startsWith(authBanner)) {
            this.#signedOut("native-auth-banner");
          }
        },
        ready: () => start.outlet.ready,
      });
      const runtime: Runtime = { id: runtimeID, peer };
      start.runtime = runtime;
      void peer.done.catch(() => {});
      try {
        runtime.caps = startupCapabilities(
          await peer.call("initialize", initialize, budget(start.signal)),
        );
        start.signal.throwIfAborted();
        return runtime;
      } catch (error) {
        await peer.close();
        throw error;
      }
    })();
    start.opening = operation;
    try {
      const runtime = await operation;
      const disconnected = () => {
        if (
          this.#start !== start || start.signal.aborted ||
          start.runtime !== runtime
        ) return;
        void this.#recycle(start, runtime).catch(() => {});
      };
      void runtime.peer.done.then(disconnected, disconnected);
      return runtime;
    } finally {
      if (start.opening === operation) start.opening = undefined;
    }
  }

  #connected() {
    this.#emit({ type: "status", state: "connected" });
    this.#emit({ type: "auth.updated", status: this.#auth });
  }

  async start(call: AdapterCall) {
    if (this.#start || this.#stopping) {
      throw failure("conflict", "acp-already-started");
    }
    const controller = new AbortController();
    const hooks = createStartHooks<HookInvocation, HookDecision>({
      host: this.context.hooks,
      manifest: hookManifest,
      startToken: call.startToken,
      signal: controller.signal,
      refuse: failure,
    });
    const start: Start = {
      hooks,
      gate: createApprovalGate(hooks),
      startToken: call.startToken,
      controller,
      signal: controller.signal,
      outlet: createEventOutlet(
        (event) => this.context.sink.emit(event),
        controller.signal,
      ),
    };
    this.#start = start;
    this.#auth = { state: "unknown" };
    // The call bounds only the start itself, not the started lifetime.
    const cancel = () => controller.abort(call.signal.reason);
    call.signal.addEventListener("abort", cancel, { once: true });
    try {
      call.signal.throwIfAborted();
      const host = await this.hostFor(this.context.settings).catch(() => {
        throw failure("invalid", "local-host-unavailable");
      });
      start.signal.throwIfAborted();
      start.local = createLocalLifetime(host);
      start.process = await this.#process(start);
      const runtime = await this.#launch(start);
      this.#connected();
      return {
        runtimeVersion: runtime.caps?.version,
        capabilities,
        hooks: hookManifest,
      };
    } catch (error) {
      await this.stop(call);
      throw error;
    } finally {
      call.signal.removeEventListener("abort", cancel);
    }
  }

  #recycle(start: Start, lost: Runtime): Promise<void> {
    if (start.recycling) return start.recycling;
    start.runtime = undefined;
    this.#emit({ type: "status", state: "reconnecting" });
    for (const state of this.#sessions.values()) {
      const unsaved = state.turn?.writeAttempted && lost.caps?.load;
      this.#settle(state, "interrupted", false);
      this.#cancelOffers(state.id, false);
      if (!unsaved) continue;
      // Only the peer knows how much of this turn it has saved.
      state.fresh = false;
      state.hydrated = false;
      state.history.invalidate();
    }
    const recycling: Promise<void> = (async () => {
      await lost.peer.close();
      start.signal.throwIfAborted();
      this.#auth = { state: "unknown" };
      const replacement = await this.#launch(start);
      start.signal.throwIfAborted();
      start.recycling = undefined;
      this.#emit({
        type: "runtime.restarted",
        scope: "instance",
        previousRuntimeID: lost.id,
        runtimeID: replacement.id,
      });
      this.#connected();
      for (const state of this.#sessions.values()) {
        if (state.hydrated || !state.history.watchID) continue;
        // If this fails, the transcript stays invalid until it is watched again.
        void this.#hydrate(start, replacement, state, start.signal).catch(
          () => {},
        );
      }
    })().catch((error) => {
      if (start.recycling === recycling) start.recycling = undefined;
      if (this.#start === start && !start.signal.aborted) {
        this.#emit({
          type: "status",
          state: "unavailable",
          reason: "acp-recycle-failed",
        });
      }
      throw error;
    });
    start.recycling = recycling;
    return recycling;
  }

  stop(call: ReadCall): Promise<void> {
    if (this.#stopping) return this.#stopping;
    const start = this.#start;
    if (!start || start.startToken !== call.startToken) {
      return Promise.resolve();
    }
    start.controller.abort();
    this.#start = undefined;
    this.#stopping = (async () => {
      const opening = await start.opening?.catch(() => undefined);
      try {
        try {
          await Promise.all([
            opening?.peer.close(),
            start.runtime?.peer.close(),
            start.recycling?.catch(() => {}),
            Promise.allSettled(this.#replays),
          ]);
        } finally {
          await start.local?.close();
        }
      } finally {
        this.#sessions.clear();
        this.#offers.clear();
        this.#held.clear();
        this.#reserved.clear();
        this.#closed.clear();
        this.#replies.clear();
        this.#created.clear();
        this.#stopping = undefined;
      }
    })();
    return this.#stopping;
  }

  #summary(state: Session): SessionSummary {
    const turn = state.turn?.published ? state.turn : undefined;
    return {
      id: state.id,
      workspace: state.cwd as WorkspaceRef,
      title: state.title,
      updatedAt: state.updatedAt,
      activity: {
        authority: turn || state.fresh
          ? "live"
          : state.hydrated
          ? "cached"
          : "unknown",
        activeTurnIDs: turn ? [turn.admission.turnID] : [],
        work: turn ? "active" : state.fresh ? "none" : "unknown",
      },
      activeOptions: activeOptionsOf(state.options),
    };
  }

  #remember(
    result: Row,
    cwd: string,
    snapshotGeneration = this.#sessionGeneration,
  ): Session {
    const id = requiredText(result.sessionId) as SessionID;
    const existing = this.#sessions.get(id);
    if (existing) {
      if (existing.generation <= snapshotGeneration) {
        existing.title = text(result.title) ?? existing.title;
        existing.updatedAt = timestamp(result.updatedAt) ?? existing.updatedAt;
        existing.generation = ++this.#sessionGeneration;
      }
      return existing;
    }
    const state: Session = {
      id,
      cwd: text(result.cwd) ?? cwd,
      title: text(result.title),
      updatedAt: timestamp(result.updatedAt),
      history: new AcpHistory(id, (event) => this.#emit(event)),
      deliveries: new Map(),
      rejected: new Set(),
      generation: ++this.#sessionGeneration,
      options: optionsOf(result) ?? [],
      fresh: false,
      announced: false,
      hydrated: false,
    };
    this.#sessions.set(id, state);
    return state;
  }

  #session(id: SessionID): Session {
    const found = this.#sessions.get(id);
    if (!found) throw failure("not-found", "unknown-acp-session");
    return found;
  }

  async #call(
    runtime: Runtime,
    method: string,
    params: Row,
    signal: AbortSignal,
    writes = false,
  ) {
    try {
      return await runtime.peer.call(method, params, budget(signal));
    } catch (error) {
      if (error instanceof RpcError && error.signIn) {
        if (this.#start?.runtime === runtime) {
          this.#signedOut("native-auth-required");
        }
        throw failure("auth", "acp-login-required");
      }
      if (error instanceof RpcError && error.code === -32002) {
        throw failure("not-found", "native-session-missing");
      }
      if (error instanceof AdapterError) throw error;
      if (error instanceof RpcError) {
        throw failure("unavailable", "acp-request-rejected");
      }
      throw failure(
        signal.aborted ? "aborted" : "unavailable",
        "acp-transport-unavailable",
        writes ? "uncertain" : "none",
      );
    }
  }

  #options(state: Session, value: Row) {
    const options = optionsOf(value);
    if (options) {
      state.options = options;
      state.generation = ++this.#sessionGeneration;
      this.#emit({ type: "options.updated", sessionID: state.id, options });
    }
  }

  #setup(state: Session) {
    return { sessionId: state.id, cwd: state.cwd, mcpServers: [] };
  }

  async #loadForMutation(
    runtime: Runtime,
    state: Session,
    signal: AbortSignal,
  ) {
    if (state.loaded === runtime.id) return;
    if (!runtime.caps?.resume && !runtime.caps?.load) {
      throw failure("unsupported", "acp-session-cannot-resume");
    }
    state.loading ??= (async () => {
      const method = runtime.caps?.resume ? "session/resume" : "session/load";
      const result = await this.#call(
        runtime,
        method,
        this.#setup(state),
        signal,
      );
      if (this.#start?.runtime !== runtime || signal.aborted) {
        throw failure("aborted", "stale-acp-load");
      }
      state.loaded = runtime.id;
      this.#announce(state, runtime.caps?.resume ? "resume" : "load");
      this.#options(state, result);
    })().finally(() => state.loading = undefined);
    await state.loading;
  }

  readonly sessions: SessionStoreCapability = {
    list: async (query, call) => {
      const { start, runtime } = this.#active(call);
      const asOf = this.context.sink.seq;
      const cwd = query?.workspace ?? start.process!.cwd!;
      const summary = (state: Session) => this.#summary(state);
      if (!runtime.caps?.list) {
        return {
          items: [...this.#sessions.values()].filter((state) =>
            state.cwd === cwd
          ).map(summary),
          authority: "partial" as const,
          asOf,
        };
      }
      try {
        const generation = this.#sessionGeneration;
        const result = await this.#call(runtime, "session/list", {
          cwd,
          cursor: query?.cursor,
        }, call.signal);
        this.#requireRuntime(start, runtime, call);
        if (!Array.isArray(result.sessions)) {
          throw failure("unavailable", "invalid-acp-inventory");
        }
        const nextCursor = text(result.nextCursor);
        const seen = new Map(
          rows(result.sessions).map((row) => {
            const state = this.#remember(row, cwd, generation);
            return [state.id, state] as const;
          }),
        );
        if (!nextCursor && !query?.cursor) {
          for (const state of this.#sessions.values()) {
            if (state.generation > generation && state.cwd === cwd) {
              seen.set(state.id, state);
            }
          }
        }
        const items = [...seen.values()].map(summary).filter((state) =>
          query?.changedSince === undefined ||
          (state.updatedAt ?? 0) >= query.changedSince
        );
        return {
          items,
          nextCursor,
          // Without a workspace only the default directory was listed.
          authority: nextCursor || query?.cursor || !query?.workspace
            ? "partial" as const
            : "complete" as const,
          asOf,
        };
      } catch (error) {
        if (error instanceof AdapterError && error.category === "auth") {
          return { items: [], authority: "unknown" as const, asOf };
        }
        if (error instanceof AdapterError) throw error;
        throw failure("unavailable", "invalid-acp-inventory");
      }
    },
    get: async (id, call) => {
      this.#active(call);
      const asOf = this.context.sink.seq;
      if (!this.#sessions.has(id)) {
        await this.sessions.list(undefined, call);
        if (!this.#sessions.has(id)) {
          // It may still exist in a directory that was not listed.
          return { session: null, authority: "unknown" as const, asOf };
        }
      }
      const session = this.#summary(this.#session(id));
      return { session, authority: session.activity.authority, asOf };
    },
    create: (input, call) => {
      const { start, runtime } = this.#active(call);
      if (Object.keys(input.options ?? {}).length) {
        throw failure("unsupported", "acp-create-options-not-supported");
      }
      const key = input.idempotencyKey;
      const previous = key && this.#created.get(key);
      if (previous) return previous;
      const cwd = input.workspace ?? start.process!.cwd!;
      const created = withEffect(call, async () => {
        this.#requireRuntime(start, runtime, call);
        const result = await this.#call(
          runtime,
          "session/new",
          {
            cwd,
            mcpServers: [],
          },
          call.signal,
          true,
        );
        if (this.#start !== start || start.runtime !== runtime) {
          throw failure("unavailable", "acp-runtime-changed", "uncertain");
        }
        const state = this.#remember(result, cwd);
        state.title ??= input.title;
        state.loaded = runtime.id;
        state.fresh = true;
        state.hydrated = true;
        this.#announce(state, "new");
        const session = this.#summary(state);
        this.#emit({ type: "session.upsert", session });
        return { session };
      });
      if (key) {
        this.#created.set(key, created);
        void created.catch(() => {
          if (this.#created.get(key) === created) this.#created.delete(key);
        });
      }
      return created;
    },
    messages: async (query, call) => {
      const { start, runtime } = this.#active(call);
      const asOf = this.context.sink.seq;
      const state = this.#session(query.sessionID);
      const { historyRevision } = state.history;
      if (query.snapshotID && query.snapshotID !== historyRevision) {
        throw failure("conflict", "stale-acp-history");
      }
      const partial = !!state.turn || !runtime.caps?.load;
      const messages = partial || state.fresh
        ? state.history.snapshot()
        : (await this.#replay(start, state, call.signal)).snapshot();
      const end = query.cursor === undefined
        ? messages.length
        : Number(query.cursor);
      const limit = query.limit ?? 100;
      if (
        !Number.isSafeInteger(end) || end < 0 || end > messages.length ||
        !Number.isSafeInteger(limit) || limit < 1
      ) {
        throw failure("invalid", "acp-history-page-invalid");
      }
      const beginning = Math.max(0, end - limit);
      return {
        sessionID: query.sessionID,
        snapshotID: historyRevision,
        historyRevision,
        items: messages.slice(beginning, end),
        olderCursor: beginning ? String(beginning) : undefined,
        coverage: query.cursor
          ? "range" as const
          : beginning
          ? "tail" as const
          : "complete" as const,
        authority: partial || beginning || query.cursor
          ? "partial" as const
          : "complete" as const,
        asOf,
      };
    },
  };

  #replay(start: Start, state: Session, signal: AbortSignal) {
    const operation = (async () => {
      const deadline = budget(AbortSignal.any([start.signal, signal]));
      const history = new AcpHistory(
        state.id,
        (event) => this.#emit(event),
        state.history.lineage,
      );
      const handlers: RpcHandlers = {
        notification(method, params) {
          if (method === "session/update" && params.sessionId === state.id) {
            history.update(params.update, true);
          }
        },
        request: () => false,
        stray() {},
      };
      const pipe = await start.local!.host.process.pipe(
        start.process!,
        deadline,
      );
      const peer = new RpcPeer(pipe, handlers);
      void peer.done.catch(() => {});
      try {
        startupCapabilities(
          await peer.call("initialize", initialize, deadline),
        );
        await peer.call("session/load", this.#setup(state), deadline);
        history.finish("completed");
        return history;
      } finally {
        await peer.close();
      }
    })().catch((error) => {
      if (error instanceof AdapterError) throw error;
      throw failure(
        signal.aborted ? "aborted" : "unavailable",
        "acp-replay-failed",
      );
    });
    this.#replays.add(operation);
    void operation.then(
      () => this.#replays.delete(operation),
      () => this.#replays.delete(operation),
    );
    return operation;
  }

  async #hydrate(
    start: Start,
    runtime: Runtime,
    state: Session,
    signal: AbortSignal,
  ) {
    if (state.hydrated) return;
    if (!runtime.caps?.load) {
      throw failure("unsupported", "acp-history-replay-unavailable");
    }
    state.hydrating ??= this.#replay(start, state, start.signal).then(
      (history) => {
        if (this.#start !== start || start.signal.aborted) {
          throw failure("aborted", "stale-acp-replay");
        }
        const { watchID } = state.history;
        state.history = history;
        state.hydrated = true;
        if (watchID) history.watch(watchID);
      },
    ).finally(() => state.hydrating = undefined);
    await state.hydrating;
    signal.throwIfAborted();
  }

  readonly transcripts: TranscriptWatchCapability = {
    watch: async (sessionID, call) => {
      const { start, runtime } = this.#active(call);
      const state = this.#session(sessionID);
      await this.#hydrate(start, runtime, state, call.signal);
      this.#requireRuntime(start, runtime, call);
      const watchID = crypto.randomUUID() as WatchID;
      state.history.watch(watchID);
      return { watchID };
    },
    unwatch: (sessionID, watchID, call) => {
      this.#active(call);
      this.#session(sessionID).history.unwatch(watchID);
      return Promise.resolve();
    },
  };

  #admit(state: Session, turn: LiveTurn) {
    if (!turn.writeAttempted || turn.published || state.turn !== turn) return;
    turn.published = true;
    state.fresh = false;
    state.generation = ++this.#sessionGeneration;
    // A replay joins adjacent text blocks the same way.
    state.history.user(turn.blocks.map((block) => block.text).join(""));
    state.deliveries.set(turn.correlation, {
      admission: turn.admission,
      status: "running",
    });
    turn.accepted.resolve();
    this.#emit({
      type: "turn.started",
      sessionID: state.id,
      turn: {
        id: turn.admission.turnID,
        trigger: "prompt",
        consumedInputs: [turn.correlation],
      },
    });
  }

  /** Tells the hooks once per start that a session is live, not on reconnects. */
  #announce(state: Session, origin: "new" | "resume" | "load") {
    if (state.announced) return;
    state.announced = true;
    this.#start?.hooks.observe("session.start", {
      sessionID: state.id,
      payload: { origin, title: state.title },
    });
  }

  /** Tells the hooks once when a tool of a live turn starts and when it ends. */
  #observeTool(
    state: Session,
    turn: LiveTurn,
    taskID: TaskID,
    tool: Extract<PartFact, { readonly kind: "tool" }>,
  ) {
    const running = tool.status === "running" || tool.status === "pending";
    const told = running ? turn.toldTools.before : turn.toldTools.after;
    if (told.has(taskID)) return;
    told.add(taskID);
    const { name, callID, input, status, output, error } = tool;
    const call = { tool: name, callID, input };
    this.#start?.hooks.observe(running ? "tool.before" : "tool.after", {
      sessionID: state.id,
      turnID: turn.admission.turnID,
      payload: running ? call : { ...call, status, output, error },
    });
  }

  /** Closes a pending approval; its callback cannot be answered again. */
  #resolve(
    { id, sessionID }: ApprovalOffer,
    by: Resolution,
    reason?: string,
  ) {
    this.#offers.delete(id);
    this.#closed.set(id, {
      sessionID,
      receipt: {
        status: by === "expired" || by === "lost"
          ? "expired"
          : "already-resolved",
      },
    });
    this.#emit({
      type: "request.resolved",
      sessionID,
      requestID: id,
      by,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  /** Reports a request that ended before the user was ever asked. */
  #conclude(offer: ApprovalOffer, by: Resolution, reason?: string) {
    this.#held.delete(offer.id);
    this.#emit({ type: "request.upsert", request: offer });
    this.#resolve(offer, by, reason);
  }

  /** The receipt of a request that ended; one never offered here is gone. */
  #closedReceipt(
    { sessionID, requestID }: Pick<RequestOffer, "sessionID"> & {
      readonly requestID: RequestID;
    },
  ): ReplyReceipt {
    const closed = this.#closed.get(requestID);
    if (closed?.sessionID !== sessionID) {
      throw failure("gone", "acp-approval-no-longer-live");
    }
    return closed.receipt;
  }

  #cancelOffers(sessionID: SessionID, canAnswer = true) {
    for (const [requestID, approval] of this.#offers) {
      if (approval.offer.sessionID !== sessionID) continue;
      this.#reserved.delete(requestID);
      if (canAnswer) {
        void approval.respond({ outcome: { outcome: "cancelled" } }).catch(
          () => {},
        );
      }
      this.#resolve(approval.offer, canAnswer ? "cancelled" : "expired");
    }
    const undecided = this.#start?.gate.cancel((held) =>
      held.sessionID === sessionID
    );
    for (const offer of undecided ?? []) {
      // The cancellation ACP wants for every open request, not a decision.
      if (canAnswer) {
        void this.#held.get(offer.id)?.({ outcome: { outcome: "cancelled" } })
          .catch(() => {});
      }
      this.#conclude(offer, canAnswer ? "cancelled" : "expired");
    }
  }

  #settle(state: Session, outcome: Outcome, canAnswer = true) {
    const turn = state.turn;
    if (!turn) return;
    this.#cancelOffers(state.id, canAnswer);
    state.turn = undefined;
    state.generation = ++this.#sessionGeneration;
    turn.settled.resolve(outcome);
    if (!turn.published) return;
    this.#start?.hooks.observe("turn.stop", {
      sessionID: state.id,
      turnID: turn.admission.turnID,
      // This adapter never continues a finished turn.
      stopHookActive: false,
      payload: { outcome },
    });
    state.deliveries.set(turn.correlation, {
      admission: turn.admission,
      status: endedStatus(outcome),
    });
    state.history.finish(outcome);
    for (const taskID of turn.openTasks) {
      this.#emit({
        type: "task.ended",
        sessionID: state.id,
        taskID,
        status: outcome === "interrupted" ? "interrupted" : "failed",
      });
    }
    this.#emit({
      type: "turn.ended",
      sessionID: state.id,
      turnID: turn.admission.turnID,
      outcome,
      resumable: outcome === "interrupted",
      consumedInputs: [turn.correlation],
    });
  }

  readonly turns: TurnCapability = {
    send: async (input, call) => {
      const { start, runtime } = this.#active(call);
      const prompt = promptBlocks(input);
      if ("refused" in prompt) {
        throw failure(prompt.refused.category, prompt.refused.code);
      }
      const state = this.#session(input.sessionID);
      if (Object.keys(input.options ?? {}).length) {
        throw failure("unsupported", "acp-send-options-not-supported");
      }
      await this.#hydrate(start, runtime, state, call.signal);
      this.#requireRuntime(start, runtime, call);
      const previous = state.deliveries.get(input.correlation);
      if (previous) return previous.admission;
      if (state.turn) throw failure("busy", "acp-turn-already-active");
      state.rejected.delete(input.correlation);
      const turn: LiveTurn = {
        correlation: input.correlation,
        blocks: prompt.blocks,
        admission: {
          correlation: input.correlation,
          disposition: "started",
          turnID: state.history.nextTurnID(),
        },
        settled: Promise.withResolvers<Outcome>(),
        accepted: Promise.withResolvers<void>(),
        openTasks: new Set(),
        toldTools: { before: new Set(), after: new Set() },
        writeAttempted: false,
        cancelRequested: false,
        published: false,
      };
      state.turn = turn;
      return await withEffect(call, async () => {
        this.#requireRuntime(start, runtime, call);
        if (state.turn !== turn) throw failure("aborted", "acp-turn-replaced");
        await this.#loadForMutation(runtime, state, call.signal);
        this.#requireRuntime(start, runtime, call);
        if (state.turn !== turn) throw failure("aborted", "acp-turn-replaced");
        const pending = runtime.peer.submit("session/prompt", {
          sessionId: state.id,
          prompt: turn.blocks,
        }, start.signal);
        turn.writeAttempted = true;
        const current = () =>
          this.#start === start && start.runtime === runtime &&
          state.turn === turn;
        const completed = pending.result.then((result) => {
          if (!current()) return;
          this.#admit(state, turn);
          const outcome = cancellationResult(result);
          this.#settle(
            state,
            turn.cancelRequested && outcome === "refused"
              ? "interrupted"
              : outcome,
          );
        }, (error) => {
          if (current() && error instanceof RpcError) {
            if (error.signIn) {
              this.#signedOut("native-auth-required");
            }
            this.#settle(state, "failed");
          }
          throw error;
        });
        void completed.catch(() => {});
        const signal = AbortSignal.any([call.signal, start.signal]);
        await unlessAborted(pending.written, signal);
        await runtime.peer.expedite(unlessAborted(
          Promise.race([turn.accepted.promise, completed]),
          signal,
        ));
        if (!turn.published) {
          throw failure(
            "unavailable",
            "acp-admission-unconfirmed",
            "uncertain",
          );
        }
        return turn.admission;
      }).catch((error) => {
        if (!turn.writeAttempted) {
          if (state.turn === turn) state.turn = undefined;
          state.rejected.add(input.correlation);
          if (!(error instanceof AdapterError) || error.effect !== "none") {
            throw failure("unavailable", "acp-prompt-not-written");
          }
        }
        throw error;
      });
    },
    lookup: async (id, correlation, call): Promise<DeliveryEvidence> => {
      const start = this.#runningStart(call);
      const state = this.#sessions.get(id);
      if (!state) return { status: "unknown" };
      const evidence = (): DeliveryEvidence | undefined => {
        const delivery = state.deliveries.get(correlation);
        return delivery &&
          { status: delivery.status, turnID: delivery.admission.turnID };
      };
      const previous = evidence();
      if (previous) return previous;
      const turn = state.turn;
      if (turn?.correlation !== correlation) {
        return {
          status: state.rejected.has(correlation) ? "lost" : "unknown",
        };
      }
      const deadline = budget(
        AbortSignal.any([call.signal, start.signal]),
        1000,
      );
      const stopped = Promise.withResolvers<void>();
      const cancel = () => stopped.resolve();
      deadline.addEventListener("abort", cancel, { once: true });
      try {
        if (!deadline.aborted) {
          const known = Promise.race([
            turn.accepted.promise,
            turn.settled.promise,
            stopped.promise,
          ]);
          await (start.runtime?.peer.expedite(known) ?? known);
        }
        this.#runningStart(call);
        return evidence() ?? { status: "unknown" };
      } finally {
        deadline.removeEventListener("abort", cancel);
      }
    },
    abort: (input, call) => {
      const { start, runtime } = this.#active(call);
      const state = this.#session(input.sessionID);
      const turn = state.turn;
      if (
        !turn?.writeAttempted ||
        (input.turnID && input.turnID !== turn.admission.turnID)
      ) {
        return Promise.resolve({ confirmed: false });
      }
      const configured = this.context.settings.abortWatchdogMs;
      const watchdog = typeof configured === "number" && configured > 0
        ? configured
        : 2000;
      return withEffect(call, async () => {
        this.#requireRuntime(start, runtime, call);
        if (state.turn !== turn) return { confirmed: false };
        turn.cancelRequested = true;
        const outcome = await runtime.peer.expedite(
          cancellationDeadline(turn, watchdog, () => {
            const write = runtime.peer.notify("session/cancel", {
              sessionId: input.sessionID,
            });
            this.#cancelOffers(input.sessionID);
            return write;
          }),
        );
        // ACP has no prompt queue, and this adapter refuses a second prompt.
        const remainingQueued: readonly string[] = [];
        if (outcome !== "wedged") {
          return { confirmed: outcome === "interrupted", remainingQueued };
        }
        start.signal.throwIfAborted();
        await this.#recycle(start, runtime);
        return { confirmed: true, remainingQueued };
      });
    },
  };

  #update(runtimeID: string, params: Row) {
    const state = this.#sessions.get(text(params.sessionId) as SessionID);
    if (!state || state.loading) return;
    const update = parseJsonRecord(params.update);
    const kind = update.sessionUpdate;
    if (kind === "config_option_update") {
      this.#options(state, update);
      return;
    }
    if (kind === "session_info_update") {
      state.title = text(update.title) ?? state.title;
      state.updatedAt = timestamp(update.updatedAt) ?? state.updatedAt;
      state.generation = ++this.#sessionGeneration;
      this.#emit({ type: "session.upsert", session: this.#summary(state) });
      return;
    }
    const turn = state.turn;
    if (
      !turn?.writeAttempted || (kind !== "agent_message_chunk" &&
        kind !== "agent_thought_chunk" && kind !== "tool_call" &&
        kind !== "tool_call_update" && kind !== "plan")
    ) return;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = parseJsonRecord(update.content);
      if (content.type !== "text" || typeof content.text !== "string") return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      requiredText(update.toolCallId);
    }
    this.#admit(state, turn);
    const tool = state.history.update(update, false);
    if (!tool) return;
    const taskID = tool.id as unknown as TaskID;
    this.#observeTool(state, turn, taskID, tool);
    if (tool.status === "running" || tool.status === "pending") {
      turn.openTasks.add(taskID);
      this.#emit({
        type: "task.upsert",
        task: {
          id: taskID,
          sessionID: state.id,
          turnID: turn.admission.turnID,
          runtimeID,
          title: tool.name,
          status: tool.status,
          lifetime: "runtime",
        },
      });
    } else {
      turn.openTasks.delete(taskID);
      this.#emit({
        type: "task.ended",
        sessionID: state.id,
        taskID,
        status: tool.status,
      });
    }
  }

  #offer(
    runtimeID: string,
    params: Row,
    respond: PendingApproval["respond"],
  ): boolean {
    const state = this.#sessions.get(text(params.sessionId) as SessionID);
    if (!state || state.loading) return false;
    if (!state.turn?.writeAttempted || state.turn.cancelRequested) {
      void respond({ outcome: { outcome: "cancelled" } }).catch(() => {});
      return true;
    }
    const offer = approvalOffer(params, {
      id: crypto.randomUUID() as RequestID,
      sessionID: state.id,
      turnID: state.turn?.admission.turnID,
      runtimeID,
    });
    const start = this.#start!;
    const tool = parseJsonRecord(params.toolCall);
    const held = start.gate.hold({
      request: offer,
      allowOnce: allowOnceOption(params),
      subject: {
        sessionID: state.id,
        turnID: offer.turnID,
        payload: approvalPayload(offer, {
          tool: text(tool.title),
          callID: text(tool.toolCallId),
        }),
      },
      carryOut: (verdict, held) =>
        this.#carryOut(start, { offer, respond }, params, verdict, held),
    });
    if (held) this.#held.set(offer.id, respond);
    else this.#publishOffer({ offer, respond });
    return true;
  }

  #publishOffer(approval: PendingApproval) {
    this.#held.delete(approval.offer.id);
    this.#offers.set(approval.offer.id, approval);
    this.#emit({ type: "request.upsert", request: approval.offer });
  }

  async #carryOut(
    start: Start,
    approval: PendingApproval,
    params: Row,
    verdict: ApprovalVerdict,
    held: HeldApproval,
  ) {
    if (verdict.action === "ask") {
      held.end();
      this.#publishOffer(approval);
      return;
    }
    const written = await approval.respond({
      outcome: verdictOutcome(params, verdict),
    }).then(() => true, () => false);
    if (this.#start !== start) return;
    held.end();
    if (written) this.#conclude(approval.offer, "hook", verdictReason(verdict));
    else this.#conclude(approval.offer, "lost");
  }

  readonly requests: RequestCapability = {
    list: (id, call) => {
      const { start, runtime } = this.#active(call);
      const items = [...this.#offers.values()].map(({ offer }) => offer).filter(
        (offer) =>
          offer.runtimeID === runtime.id &&
          (id === undefined || offer.sessionID === id),
      );
      // A request that waits for a hook is not offered yet.
      const undecided = start.gate.held().some((held) =>
        id === undefined || held.sessionID === id
      );
      return Promise.resolve({
        items,
        authority: undecided ? "partial" as const : "complete" as const,
        asOf: this.context.sink.seq,
      });
    },
    reply: async (input, call): Promise<ReplyReceipt> => {
      const { start, runtime } = this.#active(call);
      const key = JSON.stringify([
        input.sessionID,
        input.requestID,
        input.idempotencyKey,
      ]);
      const previous = this.#replies.get(key);
      if (previous) {
        const receipt = await previous;
        return receipt.status === "accepted"
          ? { status: "already-resolved" }
          : receipt;
      }
      if (this.#reserved.has(input.requestID)) {
        throw failure("busy", "acp-approval-reply-in-progress");
      }
      const approval = this.#offers.get(input.requestID);
      if (!approval) return this.#closedReceipt(input);
      if (
        approval.offer.sessionID !== input.sessionID ||
        approval.offer.runtimeID !== runtime.id
      ) {
        throw failure("gone", "acp-approval-no-longer-live");
      }
      const state = this.#session(input.sessionID);
      const turn = state.turn;
      const outcome = approvalOutcome(approval.offer, input.response);
      if (!outcome) throw failure("invalid", "invalid-acp-approval-response");
      this.#reserved.add(input.requestID);
      const pending = withEffect(call, async () => {
        this.#requireRuntime(start, runtime, call);
        if (this.#offers.get(input.requestID) !== approval) {
          return this.#closedReceipt(input);
        }
        if (state.turn !== turn) {
          throw failure("gone", "acp-approval-no-longer-live");
        }
        this.#offers.delete(input.requestID);
        let by: "reply" | "lost" = "lost";
        try {
          await unlessAborted(approval.respond({ outcome }), call.signal);
          by = "reply";
        } finally {
          if (this.#start === start) this.#resolve(approval.offer, by);
        }
        return acceptedReceipt(input.response);
      });
      this.#replies.set(key, pending);
      try {
        return await pending;
      } catch (error) {
        if (this.#replies.get(key) === pending) this.#replies.delete(key);
        throw error;
      } finally {
        if (this.#start === start) this.#reserved.delete(input.requestID);
      }
    },
  };

  readonly options: OptionCapability = {
    list: (id, call) => {
      this.#active(call);
      return Promise.resolve({
        options: id ? this.#session(id).options : [],
        asOf: this.context.sink.seq,
      });
    },
    set: ({ sessionID, options: changes }, call) => {
      const { start, runtime } = this.#active(call);
      const state = this.#session(sessionID);
      return withEffect(call, async () => {
        this.#requireRuntime(start, runtime, call);
        await this.#loadForMutation(runtime, state, call.signal);
        let applied = false;
        try {
          for (const [key, value] of Object.entries(changes)) {
            this.#requireRuntime(start, runtime, call);
            const option = state.options.find((option) => option.key === key);
            if (!option || !acceptsOptionValue(option, value)) {
              throw failure("invalid", "unsupported-acp-option-value");
            }
            const result = await this.#call(
              runtime,
              "session/set_config_option",
              { sessionId: state.id, configId: option.nativeID, value },
              call.signal,
              true,
            );
            applied = true;
            this.#requireRuntime(start, runtime, call);
            this.#options(state, result);
          }
          return { applied: appliedOptions(state.options, changes) };
        } catch (error) {
          if (
            applied && error instanceof AdapterError && error.effect === "none"
          ) {
            throw failure(error.category, error.code, "applied");
          }
          throw error;
        }
      });
    },
  };

  readonly hooks: HookControlCapability = {
    manifest: (call) => {
      this.#active(call);
      return Promise.resolve(hookManifest);
    },
    configure: async (subscriptions, call) => {
      const { hooks } = this.#active(call).start;
      const apply = hooks.prepare(subscriptions);
      await withEffect(call, () => Promise.resolve(apply()));
    },
  };

  readonly auth: AuthCapability = {
    status: (call) => {
      this.#active(call);
      return Promise.resolve(this.#auth);
    },
  };
}

/** `host` is the package-local seam that tests wrap to observe or fault the stdio peer. */
export function createAntigravityPrototype(
  { host: hostFor = hostForSettings }: { readonly host?: HostFactory } = {},
): AdapterRegistration {
  return {
    apiVersion: 1,
    kind: "antigravity-acp-prototype",
    displayName: "Antigravity ACP prototype",
    description:
      "Private Antigravity ACP peer with runtime-scoped callback approvals.",
    async check(settings, signal) {
      try {
        const host = await hostFor(settings);
        const { command, args } = binarySettings(settings);
        const found = await host.process.which(command, signal);
        if (!found.path) {
          return { status: "missing", reason: "Executable not found" };
        }
        const deadline = budget(signal);
        const profile = await privateProfile(host, "version-probe", deadline);
        const probe = await host.process.run({
          command: found.path,
          args: [...args, "--version"],
          cwd: text(settings.cwd) ?? host.home,
          maxBytes: 8192,
          ...profile,
        }, deadline);
        if (probe.exit.kind === "exited" && probe.exit.code === 0) {
          const output = new TextDecoder().decode(probe.stdout);
          const runtimeVersion = /\b(\d+\.\d+\.\d+)\b/.exec(output)?.[1];
          if (runtimeVersion) return { status: "present", runtimeVersion };
        }
        return {
          status: "unknown",
          reason: "Version probe returned no supported version",
        };
      } catch {
        return { status: "unknown", reason: "Could not probe executable" };
      }
    },
    create: (context) => new AntigravityAdapter(context, hostFor),
  };
}

export const antigravityPrototype: AdapterRegistration =
  createAntigravityPrototype();
