// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AdapterCall,
  type AdapterContext,
  AdapterError,
  type AdapterEvent,
  type AdapterInstance,
  type AdapterRegistration,
  type CorrelationID,
  type DeliveryEvidence,
  type HookControlCapability,
  type HookDecision,
  type HookInvocation,
  type MessageID,
  type OptionCapability,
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
  type LocalLifetime,
  type StartHooks,
  verdictReason,
} from "@otk/harness-local";
import { parseJsonRecord } from "@otk/json";
import {
  deliveredProgress,
  type Delivery,
  deliveryEvidence,
  endedStatus,
  type NativeInput,
  type Outcome,
  type TurnAdmission,
} from "./delivery.ts";
import { hookManifest, HookObserver } from "./hooks.ts";
import {
  type Connection,
  fault,
  id,
  launch,
  lines,
  type NativeEvent,
  nextPage,
  number,
  processSettings,
  readError,
  responseRows,
  type Row,
  rows,
  text,
} from "./http.ts";
import { nativePrompt } from "./prompt.ts";
import {
  coldMessages,
  toolResult,
  Transcript,
  watchLimit,
} from "./transcript.ts";

const pathFor = (sessionID: SessionID) =>
  `/api/session/${encodeURIComponent(sessionID)}`;
const defaultPageSize = 50;
const inputSearchSize = 100;
const withEffect = effectFence(AdapterError);

function queryURL(
  path: string,
  parameters: Record<string, string | number | undefined>,
) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(parameters)) {
    if (value !== undefined) query.set(name, String(value));
  }
  return query.size ? `${path}?${query}` : path;
}

function isMissing(error: unknown): boolean {
  return error instanceof AdapterError && error.category === "not-found";
}

function inputCorrelation(metadata: unknown): string | undefined {
  return text(parseJsonRecord(metadata)["otk.adapter.correlation"]);
}

function inboxCorrelation(item: Row): string | undefined {
  return item.type === "user"
    ? inputCorrelation(parseJsonRecord(item.payload).metadata)
    : undefined;
}

/** A failure after an earlier write of the same call took effect. */
function afterEffect(error: unknown): unknown {
  return error instanceof AdapterError && error.effect === "none"
    ? fault(error.category, error.code, "applied")
    : error;
}

function createAdmission(
  correlation: CorrelationID,
  messageID: MessageID,
): TurnAdmission {
  return {
    correlation,
    disposition: "started",
    messageID,
    turnID: `turn:${messageID}` as TurnID,
  };
}

function modelOption(value: unknown): string | undefined {
  const model = parseJsonRecord(value);
  const nativeID = text(model.id ?? model.modelID);
  const provider = text(model.providerID);
  if (nativeID && provider) return `${provider}/${nativeID}`;
}

type OptionValues = NonNullable<SessionSummary["activeOptions"]>;

/** The session's selected mode and model, in the keys `options.list` uses. */
export function sessionActiveOptions(row: Row): OptionValues | undefined {
  const values = Object.entries({
    mode: text(row.agent),
    model: modelOption(row.model),
  }).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return values.length ? Object.fromEntries(values) : undefined;
}

/** The values the harness now reports for the changed options. */
export function optionValues(
  options: readonly SessionOption[],
  keys: readonly string[],
): OptionValues {
  return Object.fromEntries(
    options.flatMap(({ key, value }) =>
      keys.includes(key) && value !== undefined ? [[key, value]] : []
    ),
  );
}

function optionModel(value: string) {
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) {
    throw fault("invalid", "invalid-model-reference");
  }
  return {
    providerID: value.slice(0, separator),
    id: value.slice(separator + 1),
  };
}

/**
 * A native permission. One that names no action is left to a human, and so is
 * one that a policy of the server requires: no client of OpenCode answers it by
 * itself either.
 */
export function nativeOffer(data: Row, runtimeID: string): RequestOffer {
  const action = text(data.action);
  const common = {
    id: id(data.id) as RequestID,
    sessionID: id(data.sessionID) as SessionID,
    runtimeID,
    lifetime: "callback",
    title: action ?? "Permission",
    description: text(data.message),
  } as const;
  if (action === undefined) {
    return {
      ...common,
      automation: "human-only",
      kind: "unknown",
      nativeKind: "permission",
      payload: data,
    };
  }
  return {
    ...common,
    automation: parseJsonRecord(data.metadata).required === true
      ? "human-only"
      : "allowed",
    kind: "approval",
    action,
    detail: Array.isArray(data.resources) ? data.resources : undefined,
    choices: [
      { id: "once", label: "Allow once", scope: "once" },
      { id: "always", label: "Always allow", scope: "always" },
      { id: "reject", label: "Reject" },
    ],
  };
}

/** Native reply body, or undefined when the response does not fit the offer. */
export function permissionReply(
  offer: RequestOffer,
  response: RequestResponse,
): Row | undefined {
  if (response.kind === "dismiss") return { decision: "reject" };
  if (
    response.kind !== "approval" || offer.kind !== "approval" ||
    !offer.choices.some((choice) => choice.id === response.choiceID)
  ) return;
  return {
    decision: response.choiceID,
    ...(response.note ? { message: response.note } : {}),
  };
}

/**
 * A native rejection with text is feedback for the model, not a dismissal, so
 * a dismiss reason stays here and the receipt says so.
 */
export function acceptedReceipt(response: RequestResponse): ReplyReceipt {
  return response.kind === "dismiss" && response.reason
    ? { status: "accepted", reason: "native-dismiss-reason-not-delivered" }
    : { status: "accepted" };
}

/** The reply that carries out what a hook decided. */
export function verdictReply(
  offer: RequestOffer,
  verdict: Exclude<ApprovalVerdict, { readonly action: "ask" }>,
): Row {
  if (verdict.action === "allow") {
    const { choiceID } = verdict;
    const reply = permissionReply(offer, { kind: "approval", choiceID });
    if (reply) return reply;
  }
  // The text tells the model why; without one, the whole step ends.
  return {
    decision: "reject",
    ...(verdict.reason ? { message: verdict.reason } : {}),
  };
}

interface LiveTurn {
  readonly correlation: CorrelationID;
  admission?: TurnAdmission;
  postSettled: boolean;
  writeAttempted: boolean;
  running: boolean;
  readonly delivered: Set<MessageID>;
}

/** An input the harness does not hold, or cannot be asked about. */
type Undelivered = {
  readonly status: "lost" | "unknown";
  readonly admission?: undefined;
};

/** How a permission ended; "hook" when OTK's hook decided it. */
type Resolution = "reply" | "native" | "hook" | "cancelled" | "expired";

/** What this adapter does, reported by every start. */
const capabilities: SessionCapabilities = {
  watchTranscript: true,
  send: true,
  deliveryModes: ["send"],
  abort: true,
  createSession: true,
  requests: true,
  options: true,
};

interface Lifetime {
  readonly startToken: string;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly outlet: EventOutlet<AdapterEvent>;
  readonly hooks: StartHooks<HookInvocation, HookDecision>;
  readonly gate: ApprovalGate<
    RequestOffer,
    Omit<HookInvocation, "hook" | "startToken">
  >;
  readonly observer: HookObserver;
  /** Owns every process and forward of this start; closed by stop(). */
  local?: LocalLifetime;
  opening?: Promise<Connection>;
  connection?: Connection;
  recovery?: Promise<void>;
}

class V2Adapter implements AdapterInstance {
  #life?: Lifetime;
  #stopping?: Promise<void>;
  readonly #transcripts = new Map<SessionID, Transcript>();
  readonly #turns = new Map<SessionID, LiveTurn>();
  readonly #offers = new Map<SessionID, Map<RequestID, RequestOffer>>();
  readonly #offerVersions = new Map<RequestID, number>();
  readonly #reserved = new Map<RequestID, RequestOffer>();
  /** Requests of this start that ended, for replies that arrive too late. */
  readonly #closed = new Map<
    RequestID,
    { readonly sessionID: SessionID; readonly receipt: ReplyReceipt }
  >();
  #offerVersion = 0;
  readonly #openTasks = new Map<SessionID, Set<TaskID>>();
  readonly #toolNames = new Map<SessionID, Map<TaskID, string>>();
  readonly #replies = new Map<string, Promise<ReplyReceipt>>();
  readonly #creations = new Map<string, Promise<{ session: SessionSummary }>>();
  readonly #deliveries = new Map<
    SessionID,
    Map<CorrelationID, Delivery>
  >();

  constructor(
    readonly context: AdapterContext,
    readonly hostFor: HostFactory,
  ) {}

  #emit(event: AdapterEvent) {
    this.#life?.outlet.emit(event);
  }

  #home(): string {
    const home = this.#life?.local?.host.home;
    if (!home) throw fault("unavailable", "native-not-connected");
    return home;
  }

  #opened(call: ReadCall): Connection {
    const life = this.#life;
    if (
      !life || call.startToken !== life.startToken ||
      life.signal.aborted || call.signal.aborted
    ) {
      throw fault("aborted", "inactive-adapter-start");
    }
    if (!life.connection) throw fault("unavailable", "native-not-connected");
    return life.connection;
  }

  #requireConnection(connection: Connection, call: ReadCall) {
    if (this.#opened(call) !== connection || connection.signal.aborted) {
      throw fault("unavailable", "native-runtime-changed");
    }
  }

  #transcript(sessionID: SessionID): Transcript {
    let transcript = this.#transcripts.get(sessionID);
    if (!transcript) {
      transcript = new Transcript(sessionID, (event) => this.#emit(event));
      this.#transcripts.set(sessionID, transcript);
    }
    return transcript;
  }

  async #launch(life: Lifetime) {
    const early: NativeEvent[] = [];
    let connected: Connection | undefined;
    const receive = (frame: NativeEvent) => {
      if (this.#life !== life || life.signal.aborted) return;
      if (!connected) {
        early.push(frame);
        return;
      }
      if (life.connection !== connected) return;
      try {
        this.#nativeEvent(frame);
      } catch {
        const sessionID = text(frame.data.sessionID) as SessionID | undefined;
        if (sessionID) {
          this.#transcripts.get(sessionID)?.invalidate(
            "invalid-native-event",
            false,
          );
        }
      }
      return life.outlet.ready;
    };
    const opening = launch(
      life.local!.host,
      this.context.settings,
      life.signal,
      receive,
    );
    life.opening = opening;
    try {
      const connection = await opening;
      if (life.signal.aborted) {
        await connection.close();
        life.signal.throwIfAborted();
      }
      life.connection = connection;
      connected = connection;
      for (const frame of early.splice(0)) receive(frame);
      const exited = () => this.#disconnected(life, connection, true);
      void connection.child.exited.then(exited, exited);
      this.#observeStream(life, connection);
      return connection;
    } finally {
      if (life.opening === opening) life.opening = undefined;
    }
  }

  async start(call: AdapterCall) {
    if (this.#life || this.#stopping) {
      throw fault("conflict", "adapter-already-started");
    }
    const controller = new AbortController();
    const hooks = createStartHooks<HookInvocation, HookDecision>({
      host: this.context.hooks,
      manifest: hookManifest,
      startToken: call.startToken,
      signal: controller.signal,
      refuse: fault,
    });
    const life: Lifetime = this.#life = {
      hooks,
      gate: createApprovalGate(hooks),
      observer: new HookObserver(),
      startToken: call.startToken,
      controller,
      signal: controller.signal,
      outlet: createEventOutlet(
        (event) => this.context.sink.emit(event),
        controller.signal,
      ),
    };
    // The call bounds only the start itself, not the started lifetime.
    const cancel = () => controller.abort(call.signal.reason);
    call.signal.addEventListener("abort", cancel, { once: true });
    try {
      call.signal.throwIfAborted();
      const host = await this.hostFor(this.context.settings).catch(() => {
        throw fault("invalid", "local-host-unavailable");
      });
      life.signal.throwIfAborted();
      life.local = createLocalLifetime(host);
      const connection = await this.#launch(life);
      this.#emit({ type: "status", state: "connected" });
      return {
        runtimeVersion: connection.version,
        storeID: text(this.context.settings.storeID),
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

  #observeStream(life: Lifetime, connection: Connection) {
    const stream = connection.stream;
    const ended = () => {
      if (connection.stream === stream) {
        this.#disconnected(life, connection, false);
      }
    };
    void stream.then(ended, ended);
  }

  #disconnected(life: Lifetime, lost: Connection, childExited: boolean) {
    if (
      this.#life !== life || life.signal.aborted || life.connection !== lost ||
      life.recovery
    ) return;
    this.#emit({ type: "status", state: "reconnecting" });
    const watches = [...this.#transcripts.values()].flatMap((transcript) => {
      const watchID = transcript.watchID;
      if (!watchID) return [];
      transcript.invalidate("gap", false);
      return [{ transcript, watchID }];
    });
    const recovery = (async () => {
      let next = lost;
      if (!childExited) {
        try {
          await lost.connectEvents(
            AbortSignal.any([life.signal, AbortSignal.timeout(1500)]),
          );
        } catch {
          childExited = true;
        }
      }
      life.signal.throwIfAborted();
      if (childExited) {
        life.connection = undefined;
        for (const [sessionID] of this.#turns) {
          this.#end(sessionID, "interrupted");
        }
        for (const sessionID of this.#openTasks.keys()) {
          this.#finishTasks(sessionID, "interrupted");
        }
        // runtime.restarted resolves these offers as expired for the client.
        for (const [sessionID, offers] of this.#offers) {
          for (const requestID of offers.keys()) {
            this.#closed.set(requestID, {
              sessionID,
              receipt: { status: "expired" },
            });
          }
        }
        this.#offers.clear();
        this.#reserved.clear();
        this.#offerVersions.clear();
        for (const offer of life.gate.drop()) this.#conclude(offer, "expired");
        await lost.close();
        life.signal.throwIfAborted();
        next = await this.#launch(life);
        life.signal.throwIfAborted();
        this.#emit({
          type: "runtime.restarted",
          scope: "instance",
          previousRuntimeID: lost.runtimeID,
          runtimeID: next.runtimeID,
        });
      }
      await Promise.allSettled([
        childExited ? undefined : this.#reconcileStream(life, next),
        ...watches.map(({ transcript, watchID }) =>
          transcript.watchID === watchID
            ? this.#reset(next, transcript, watchID, life.signal)
            : undefined
        ),
      ]);
      life.signal.throwIfAborted();
      life.recovery = undefined;
      this.#observeStream(life, next);
      this.#emit({ type: "status", state: "connected" });
    })().catch(() => {
      life.recovery = undefined;
      if (this.#life !== life || life.signal.aborted) return;
      this.#emit({
        type: "status",
        state: "unavailable",
        reason: "native-reconnect-failed",
      });
    });
    life.recovery = recovery;
  }

  #reconcileStream(life: Lifetime, connection: Connection) {
    const call: ReadCall = {
      startToken: life.startToken,
      signal: life.signal,
    };
    return Promise.allSettled([
      ...[...this.#turns].map(([sessionID, turn]) =>
        this.#recoverInput(connection, sessionID, turn.correlation, call)
      ),
      this.requests.list(undefined, call),
    ]);
  }

  stop(call: ReadCall): Promise<void> {
    if (this.#stopping) return this.#stopping;
    const life = this.#life;
    if (!life || life.startToken !== call.startToken) return Promise.resolve();
    life.controller.abort();
    this.#life = undefined;
    this.#stopping = (async () => {
      const opening = await life.opening?.catch(() => undefined);
      try {
        try {
          await Promise.all([
            opening?.close(),
            life.connection?.close(),
            life.recovery,
          ]);
        } finally {
          await life.local?.close();
        }
      } finally {
        this.#transcripts.clear();
        this.#turns.clear();
        this.#offers.clear();
        this.#offerVersions.clear();
        this.#reserved.clear();
        this.#closed.clear();
        this.#openTasks.clear();
        this.#toolNames.clear();
        this.#replies.clear();
        this.#creations.clear();
        this.#deliveries.clear();
        this.#stopping = undefined;
      }
    })();
    return this.#stopping;
  }

  #summary(row: Row): SessionSummary {
    const sessionID = id(row.id) as SessionID;
    const time = parseJsonRecord(row.time);
    const turn = this.#turns.get(sessionID);
    return {
      id: sessionID,
      title: text(row.title),
      workspace: text(parseJsonRecord(row.location).directory) as
        | WorkspaceRef
        | undefined,
      relations: row.parentID
        ? [{ kind: "child", sessionID: id(row.parentID) as SessionID }]
        : undefined,
      createdAt: number(time.created),
      updatedAt: number(time.updated),
      archived: time.archived !== undefined,
      activity: {
        authority: "live",
        activeTurnIDs: turn?.admission ? [turn.admission.turnID] : [],
        work: turn ? "active" : "unknown",
      },
      activeOptions: sessionActiveOptions(row),
    };
  }

  async #sessionRow(
    connection: Connection,
    sessionID: SessionID,
    signal: AbortSignal,
  ) {
    const result = parseJsonRecord(
      (await connection.json(pathFor(sessionID), signal)).data,
    );
    if (result.id !== sessionID) {
      throw fault("unavailable", "invalid-native-session");
    }
    return result;
  }

  readonly sessions: SessionStoreCapability = {
    list: async (query, call) => {
      const connection = this.#opened(call);
      const asOf = this.context.sink.seq;
      const limit = query?.limit ?? defaultPageSize;
      try {
        const response = await connection.json(
          queryURL("/api/session", {
            directory: query?.cursor ? undefined : query?.workspace,
            cursor: query?.cursor,
            limit,
          }),
          call.signal,
        );
        this.#requireConnection(connection, call);
        const nextCursor = nextPage(response, limit);
        const items = responseRows(response).map((row) => this.#summary(row))
          .filter((session) =>
            query?.changedSince === undefined ||
            (session.updatedAt ?? 0) >= query.changedSince
          );
        return {
          items,
          nextCursor,
          authority: nextCursor || query?.cursor
            ? "partial" as const
            : "complete" as const,
          asOf,
        };
      } catch (error) {
        throw readError(error, call.signal);
      }
    },
    get: async (sessionID, call) => {
      const connection = this.#opened(call);
      const asOf = this.context.sink.seq;
      try {
        const session = this.#summary(
          await this.#sessionRow(connection, sessionID, call.signal),
        );
        this.#requireConnection(connection, call);
        return { session, authority: "live" as const, asOf };
      } catch (error) {
        if (isMissing(error)) {
          return { session: null, authority: "live" as const, asOf };
        }
        throw readError(error, call.signal);
      }
    },
    create: (input, call) => {
      const connection = this.#opened(call);
      if (Object.keys(input.options ?? {}).length) {
        throw fault("unsupported", "create-options-not-supported");
      }
      const key = input.idempotencyKey;
      const existing = key ? this.#creations.get(key) : undefined;
      if (existing) return existing;
      const location = {
        directory: input.workspace ??
          processSettings(this.context.settings, this.#home()).cwd,
      };
      const pending = withEffect(call, async () => {
        this.#requireConnection(connection, call);
        const response = await connection.json("/api/session", call.signal, {
          title: input.title,
          location,
        });
        if (this.#life?.connection !== connection) {
          throw fault("unavailable", "native-runtime-changed", "uncertain");
        }
        const session = this.#summary(parseJsonRecord(response.data));
        this.#emit({ type: "session.upsert", session });
        return { session };
      });
      if (key) {
        this.#creations.set(key, pending);
        void pending.catch(() => {
          if (this.#creations.get(key) === pending) this.#creations.delete(key);
        });
      }
      return pending;
    },
    messages: async (query, call) => {
      const connection = this.#opened(call);
      const asOf = this.context.sink.seq;
      const transcript = this.#transcript(query.sessionID);
      const { historyRevision, historyGeneration } = transcript;
      if (query.snapshotID && query.snapshotID !== historyRevision) {
        throw fault("conflict", "stale-history-revision");
      }
      const limit = query.limit ?? defaultPageSize;
      try {
        const response = await connection.json(
          queryURL(`${pathFor(query.sessionID)}/message`, {
            limit,
            cursor: query.cursor,
          }),
          call.signal,
        );
        this.#requireConnection(connection, call);
        if (transcript.historyGeneration !== historyGeneration) {
          throw fault("conflict", "stale-history-revision");
        }
        const olderCursor = nextPage(response, limit);
        return {
          sessionID: query.sessionID,
          snapshotID: historyRevision,
          historyRevision,
          items: coldMessages(response),
          olderCursor,
          coverage: query.cursor
            ? "range" as const
            : olderCursor
            ? "tail" as const
            : "complete" as const,
          authority: olderCursor || query.cursor
            ? "partial" as const
            : "complete" as const,
          asOf,
        };
      } catch (error) {
        throw readError(error, call.signal);
      }
    },
  };

  async #reset(
    connection: Connection,
    transcript: Transcript,
    watchID: WatchID,
    signal: AbortSignal,
  ) {
    const watch = transcript.begin(watchID);
    try {
      const snapshot = await connection.json(
        queryURL(`${pathFor(transcript.sessionID)}/message`, {
          limit: watchLimit,
        }),
        signal,
      );
      signal.throwIfAborted();
      connection.signal.throwIfAborted();
      transcript.install(watch, snapshot);
    } catch (error) {
      transcript.cancel(watchID);
      throw readError(error, signal);
    }
  }

  readonly transcripts: TranscriptWatchCapability = {
    watch: async (sessionID, call) => {
      const connection = this.#opened(call);
      const watchID = crypto.randomUUID() as WatchID;
      await this.#reset(
        connection,
        this.#transcript(sessionID),
        watchID,
        call.signal,
      );
      return { watchID };
    },
    unwatch: (sessionID, watchID, call) => {
      this.#opened(call);
      this.#transcripts.get(sessionID)?.cancel(watchID);
      return Promise.resolve();
    },
  };

  #remember(sessionID: SessionID, delivery: Delivery) {
    const entries = this.#deliveries.get(sessionID) ?? new Map();
    entries.set(delivery.admission.correlation, delivery);
    this.#deliveries.set(sessionID, entries);
  }

  #delivery(sessionID: SessionID, correlation: CorrelationID) {
    return this.#deliveries.get(sessionID)?.get(correlation);
  }

  #admit(
    sessionID: SessionID,
    correlation: CorrelationID,
    messageID: MessageID,
  ) {
    const recorded = this.#delivery(sessionID, correlation);
    if (recorded) return recorded.admission;
    const admission = createAdmission(correlation, messageID);
    this.#remember(sessionID, { admission, status: "unknown" });
    const turn = this.#turns.get(sessionID);
    if (turn?.correlation !== correlation) return admission;
    turn.admission = admission;
    turn.running = turn.delivered.has(messageID);
    this.#emit({
      type: "turn.started",
      sessionID,
      turn: {
        id: admission.turnID,
        trigger: "prompt",
        consumedInputs: [correlation],
      },
    });
    return admission;
  }

  #finishTasks(sessionID: SessionID, outcome: Outcome) {
    const tasks = this.#openTasks.get(sessionID);
    this.#openTasks.delete(sessionID);
    this.#toolNames.delete(sessionID);
    for (const taskID of tasks ?? []) {
      this.#emit({
        type: "task.ended",
        sessionID,
        taskID,
        status: outcome === "interrupted" ? "interrupted" : "failed",
      });
    }
  }

  #end(
    sessionID: SessionID,
    outcome: Outcome,
    status: DeliveryEvidence["status"] = endedStatus(outcome),
  ) {
    this.#finishTasks(sessionID, outcome);
    const turn = this.#turns.get(sessionID);
    if (!turn) return;
    this.#turns.delete(sessionID);
    if (!turn.admission) return;
    this.#remember(sessionID, {
      admission: { ...turn.admission, disposition: "handled" },
      status,
    });
    this.#emit({
      type: "turn.ended",
      sessionID,
      turnID: turn.admission.turnID,
      outcome,
      resumable: outcome === "interrupted",
      consumedInputs: [turn.admission.correlation],
    });
  }

  async #findInput(
    connection: Connection,
    sessionID: SessionID,
    correlation: CorrelationID,
    signal: AbortSignal,
  ): Promise<NativeInput | undefined> {
    const path = pathFor(sessionID);
    const inbox = await connection.json(`${path}/inbox`, signal);
    const queued = responseRows(inbox).find((row) =>
      inboxCorrelation(row) === correlation
    );
    if (queued) {
      return {
        messageID: id(queued.id) as MessageID,
        delivered: false,
        newest: true,
      };
    }
    let newest = true;
    let cursor: string | undefined;
    const visited = new Set<string>();
    do {
      const page = await connection.json(
        queryURL(`${path}/message`, { limit: inputSearchSize, cursor }),
        signal,
      );
      const inputs = responseRows(page).filter((row) => row.type === "user");
      const index = inputs.findIndex((row) =>
        inputCorrelation(row.metadata) === correlation
      );
      if (index >= 0) {
        return {
          messageID: id(inputs[index].id) as MessageID,
          delivered: true,
          createdAt: number(parseJsonRecord(inputs[index].time).created),
          newest: newest && index === 0,
        };
      }
      newest &&= !inputs.length;
      cursor = nextPage(page, inputSearchSize);
      if (!cursor) break;
      if (visited.has(cursor)) {
        throw fault("unavailable", "native-history-cursor-repeated");
      }
      visited.add(cursor);
    } while (cursor);
  }

  async #recoverInput(
    connection: Connection,
    sessionID: SessionID,
    correlation: CorrelationID,
    call: ReadCall,
  ): Promise<Delivery | Undelivered> {
    const turn = this.#turns.get(sessionID);
    const input = await this.#findInput(
      connection,
      sessionID,
      correlation,
      call.signal,
    );
    this.#requireConnection(connection, call);
    const owned = () =>
      this.#turns.get(sessionID) === turn && turn?.correlation === correlation
        ? turn
        : undefined;
    const remembered = this.#delivery(sessionID, correlation);
    if (remembered?.admission.disposition === "handled") return remembered;
    if (input) {
      let progress: ReturnType<typeof deliveredProgress> = { status: "queued" };
      if (input.delivered) {
        const session = await this.#sessionRow(
          connection,
          sessionID,
          call.signal,
        );
        this.#requireConnection(connection, call);
        progress = deliveredProgress(session, input);
        const running = owned();
        if (running) {
          running.delivered.add(input.messageID);
          running.running = true;
        }
      }
      const { status, outcome } = progress;
      const admission = this.#admit(sessionID, correlation, input.messageID);
      if (outcome) {
        if (owned()) this.#end(sessionID, outcome);
        else {
          this.#remember(sessionID, {
            admission: { ...admission, disposition: "handled" },
            status,
          });
        }
      }
      const delivery = this.#delivery(sessionID, correlation)!;
      if (delivery.admission.disposition === "handled") return delivery;
      return {
        admission,
        status: owned()?.running ? "running" : status,
      };
    }
    if (remembered) {
      return {
        ...remembered,
        status: owned()?.running ? "running" : "unknown",
      };
    }
    if (this.#turns.get(sessionID)?.correlation === correlation) {
      if (!turn?.postSettled || this.#turns.get(sessionID) !== turn) {
        return { status: "unknown" };
      }
      this.#turns.delete(sessionID);
    }
    return { status: "lost" };
  }

  /** Cancels prompts the agent has not taken yet; returns those still queued. */
  async #clearQueue(
    connection: Connection,
    sessionID: SessionID,
    signal: AbortSignal,
  ): Promise<readonly string[]> {
    const path = `${pathFor(sessionID)}/inbox`;
    const queued = async () =>
      responseRows(await connection.json(path, signal))
        .filter((row) => row.type === "user").map((row) => id(row.id));
    for (const inboxID of await queued()) {
      await connection.remove(`${path}/${encodeURIComponent(inboxID)}`, signal);
    }
    return await queued();
  }

  readonly turns: TurnCapability = {
    send: async (input, call) => {
      const connection = this.#opened(call);
      const { sessionID, correlation } = input;
      const prompt = nativePrompt(input);
      if (Object.keys(input.options ?? {}).length) {
        throw fault("unsupported", "send-options-not-supported");
      }
      const active = this.#turns.get(sessionID);
      const old = this.#delivery(sessionID, correlation);
      if (old && active?.correlation !== correlation) return old.admission;
      if (active?.correlation === correlation) {
        const evidence = await this.#recoverInput(
          connection,
          sessionID,
          correlation,
          call,
        );
        if (evidence.admission) return evidence.admission;
      }
      // A lost input has just given up its turn, so this call sends it again.
      if (this.#turns.has(sessionID)) {
        throw fault("busy", "turn-already-active");
      }
      const turn: LiveTurn = {
        correlation,
        postSettled: false,
        running: false,
        writeAttempted: false,
        delivered: new Set(),
      };
      this.#transcript(sessionID);
      this.#turns.set(sessionID, turn);
      try {
        const evidence = await this.#recoverInput(
          connection,
          sessionID,
          correlation,
          call,
        );
        if (evidence.admission) {
          return evidence.admission;
        }
        return await withEffect(call, async () => {
          this.#requireConnection(connection, call);
          if (this.#turns.get(sessionID) !== turn) {
            throw fault("unavailable", "native-runtime-changed");
          }
          turn.writeAttempted = true;
          const response = await connection.json(
            `${pathFor(sessionID)}/prompt`,
            call.signal,
            {
              ...prompt,
              metadata: { "otk.adapter.correlation": correlation },
            },
            () => {
              turn.postSettled = true;
            },
          );
          if (this.#life?.connection !== connection) {
            throw fault("unavailable", "native-runtime-changed", "uncertain");
          }
          const item = parseJsonRecord(response.data);
          if (inboxCorrelation(item) !== correlation) {
            throw fault(
              "unavailable",
              "native-admission-mismatch",
              "uncertain",
            );
          }
          return this.#admit(sessionID, correlation, id(item.id) as MessageID);
        });
      } catch (error) {
        if (
          !turn.admission && this.#turns.get(sessionID) === turn &&
          (!turn.writeAttempted ||
            (error instanceof AdapterError && error.effect === "none"))
        ) {
          this.#turns.delete(sessionID);
        }
        throw turn.writeAttempted ? error : readError(error, call.signal);
      }
    },
    lookup: async (
      sessionID,
      correlation,
      call,
    ): Promise<DeliveryEvidence> => {
      const connection = this.#opened(call);
      const old = this.#delivery(sessionID, correlation);
      if (old?.admission.disposition === "handled") {
        return deliveryEvidence(old);
      }
      try {
        const found = await this.#recoverInput(
          connection,
          sessionID,
          correlation,
          call,
        );
        return found.admission
          ? deliveryEvidence(found)
          : { status: found.status };
      } catch (error) {
        if (
          old && this.#life?.connection === connection && !call.signal.aborted
        ) {
          return deliveryEvidence(
            this.#delivery(sessionID, correlation) ?? old,
          );
        }
        if (
          isMissing(error) && !call.signal.aborted &&
          this.#life?.connection === connection
        ) {
          return { status: "lost" };
        }
        throw readError(error, call.signal);
      }
    },
    abort: (input, call) => {
      const connection = this.#opened(call);
      const turn = this.#turns.get(input.sessionID);
      if (
        !turn?.admission ||
        (input.turnID && input.turnID !== turn.admission.turnID)
      ) {
        return Promise.resolve({ confirmed: false });
      }
      return withEffect(call, async () => {
        this.#requireConnection(connection, call);
        if (this.#turns.get(input.sessionID) !== turn) {
          return { confirmed: false };
        }
        const confirmed = await this.#interrupt(
          connection,
          input.sessionID,
          call.signal,
        );
        if (!input.clearQueued) return { confirmed };
        // An interrupted session keeps its queue until the next run.
        const remainingQueued = await this.#clearQueue(
          connection,
          input.sessionID,
          call.signal,
        ).catch((error) => {
          throw afterEffect(error);
        });
        return { confirmed, remainingQueued };
      });
    },
  };

  #requestMap(sessionID: SessionID) {
    let offers = this.#offers.get(sessionID);
    if (!offers) this.#offers.set(sessionID, offers = new Map());
    return offers;
  }

  #upsertOffer(offer: RequestOffer) {
    this.#offerVersions.set(offer.id, ++this.#offerVersion);
    const offers = this.#requestMap(offer.sessionID);
    if (offers.has(offer.id)) return;
    offers.set(offer.id, offer);
    this.#emit({ type: "request.upsert", request: offer });
  }

  #resolve(
    sessionID: SessionID,
    requestID: RequestID,
    by: Resolution,
    reason?: string,
  ) {
    this.#offerVersions.set(requestID, ++this.#offerVersion);
    if (this.#offers.get(sessionID)?.delete(requestID)) {
      this.#closed.set(requestID, {
        sessionID,
        receipt: { status: by === "expired" ? "expired" : "already-resolved" },
      });
      this.#emit({
        type: "request.resolved",
        sessionID,
        requestID,
        by,
        ...(reason === undefined ? {} : { reason }),
      });
    }
  }

  /** Reports a request that ended before the user was ever asked. */
  #conclude(offer: RequestOffer, by: Resolution, reason?: string) {
    this.#upsertOffer(offer);
    this.#resolve(offer.sessionID, offer.id, by, reason);
  }

  /** Lets OTK's hook decide a pending permission first, if it subscribed. */
  #receiveOffer(connection: Connection, offer: RequestOffer, data: Row) {
    const life = this.#life;
    const { id: requestID, sessionID } = offer;
    if (!life) return;
    this.#offerVersions.set(requestID, ++this.#offerVersion);
    const callID = text(parseJsonRecord(data.source).id);
    const held = !this.#offers.get(sessionID)?.has(requestID) &&
      life.gate.hold({
        request: offer,
        allowOnce: offer.kind === "approval"
          ? offer.choices.find(({ scope }) => scope === "once")?.id
          : undefined,
        subject: {
          sessionID,
          turnID: this.#runningTurn(sessionID),
          payload: approvalPayload(offer, {
            callID,
            tool: this.#toolNames.get(sessionID)?.get(callID as TaskID),
          }),
        },
        carryOut: (verdict, held) =>
          this.#carryOut(life, connection, offer, verdict, held),
      });
    if (!held) this.#upsertOffer(offer);
  }

  async #carryOut(
    life: Lifetime,
    connection: Connection,
    offer: RequestOffer,
    verdict: ApprovalVerdict,
    held: HeldApproval,
  ) {
    const by = verdict.action === "ask"
      ? undefined
      : await this.#replyForHook(connection, offer, verdict, life.signal);
    if (life.signal.aborted || held.signal.aborted) return;
    held.end();
    if (by === undefined || verdict.action === "ask") this.#upsertOffer(offer);
    else {
      this.#conclude(
        offer,
        by,
        by === "hook" ? verdictReason(verdict) : undefined,
      );
    }
  }

  /**
   * Who ended the request, or undefined when the server still waits for an
   * answer or does not say: then the user decides.
   */
  async #replyForHook(
    connection: Connection,
    offer: RequestOffer,
    verdict: Exclude<ApprovalVerdict, { readonly action: "ask" }>,
    signal: AbortSignal,
  ): Promise<"hook" | "native" | undefined> {
    const { id: requestID, sessionID } = offer;
    try {
      await connection.json(
        `${pathFor(sessionID)}/permission/${
          encodeURIComponent(requestID)
        }/reply`,
        signal,
        verdictReply(offer, verdict),
      );
      return "hook";
    } catch (error) {
      if (isMissing(error)) return "native";
    }
    try {
      const pending = await this.#permissions(connection, sessionID, signal);
      return pending.some((row) => row.id === requestID) ? undefined : "hook";
    } catch {
      return undefined;
    }
  }

  /**
   * Interrupts the session. Hooks that decide one of its requests are over at
   * once; a request that survives, because nothing was interrupted, goes to the
   * user.
   */
  async #interrupt(
    connection: Connection,
    sessionID: SessionID,
    signal: AbortSignal,
  ): Promise<boolean> {
    const life = this.#life!;
    const cancelled = life.gate.cancel((offer) =>
      offer.sessionID === sessionID
    );
    const version = ++this.#offerVersion;
    let confirmed = false;
    try {
      const response = await connection.json(
        `${pathFor(sessionID)}/interrupt`,
        signal,
        {},
      );
      confirmed = response.interrupted === true;
      return confirmed;
    } finally {
      if (this.#life === life && life.connection === connection) {
        for (const offer of cancelled) {
          if (confirmed) this.#conclude(offer, "cancelled");
          else if ((this.#offerVersions.get(offer.id) ?? 0) <= version) {
            this.#upsertOffer(offer);
          }
        }
      }
    }
  }

  /** The receipt of a request that ended; one never offered here is gone. */
  #closedReceipt(sessionID: SessionID, requestID: RequestID): ReplyReceipt {
    const closed = this.#closed.get(requestID);
    if (closed?.sessionID !== sessionID) {
      throw fault("gone", "permission-no-longer-pending");
    }
    return closed.receipt;
  }

  /**
   * Pending native permissions. The server lists those of all sessions only for
   * its default directory, so sessions with a known offer are asked by name.
   */
  async #permissions(
    connection: Connection,
    sessionID: SessionID | undefined,
    signal: AbortSignal,
  ): Promise<readonly Row[]> {
    const read = async (path: string) =>
      responseRows(await connection.json(path, signal));
    if (sessionID) return await read(`${pathFor(sessionID)}/permission`);
    const known = new Set([
      ...[...this.#offers].flatMap(([id, { size }]) => size ? [id] : []),
      ...this.#life?.gate.held().map((offer) => offer.sessionID) ?? [],
    ]);
    const lists = await Promise.all([
      read("/api/permission/request"),
      ...[...known].map((id) =>
        read(`${pathFor(id)}/permission`).catch((error) => {
          if (isMissing(error)) return [];
          throw error;
        })
      ),
    ]);
    return lists.flat();
  }

  readonly requests: RequestCapability = {
    list: async (sessionID, call) => {
      const connection = this.#opened(call);
      const asOf = this.context.sink.seq;
      const version = this.#offerVersion;
      try {
        const native = await this.#permissions(
          connection,
          sessionID,
          call.signal,
        );
        this.#requireConnection(connection, call);
        const { gate } = this.#life!;
        const inScope = (id: SessionID) =>
          sessionID === undefined || id === sessionID;
        const pending = new Set(native.map((row) => row.id));
        for (
          const offer of gate.cancel((held) =>
            inScope(held.sessionID) && !pending.has(held.id) &&
            (this.#offerVersions.get(held.id) ?? 0) <= version
          )
        ) this.#conclude(offer, "native");
        const current = new Map<RequestID, RequestOffer>();
        for (const row of native) {
          const offer = nativeOffer(row, connection.runtimeID);
          if ((this.#offerVersions.get(offer.id) ?? 0) <= version) {
            this.#receiveOffer(connection, offer, row);
          }
          const found = this.#offers.get(offer.sessionID)?.get(offer.id);
          if (found) current.set(found.id, found);
        }
        for (const [id, offers] of this.#offers) {
          if (!inScope(id)) continue;
          for (const offer of offers.values()) {
            if (current.has(offer.id)) continue;
            if (
              (this.#offerVersions.get(offer.id) ?? 0) > version ||
              this.#reserved.has(offer.id)
            ) {
              current.set(offer.id, offer);
            } else {
              this.#resolve(id, offer.id, "native");
            }
          }
        }
        return {
          items: [...current.values()],
          // A session elsewhere may hold a request no event told us about, and
          // one that waits for a hook is not offered yet.
          authority: sessionID && !gate.held().some((held) =>
              inScope(held.sessionID)
            )
            ? "complete" as const
            : "partial" as const,
          asOf,
        };
      } catch (error) {
        throw readError(error, call.signal);
      }
    },
    reply: async (input, call): Promise<ReplyReceipt> => {
      const connection = this.#opened(call);
      const { sessionID, requestID } = input;
      const key = JSON.stringify([sessionID, requestID, input.idempotencyKey]);
      const previous = this.#replies.get(key);
      if (previous) {
        const receipt = await previous;
        return receipt.status === "accepted"
          ? { status: "already-resolved" }
          : receipt;
      }
      const offer = this.#offers.get(sessionID)?.get(requestID);
      if (!offer) return this.#closedReceipt(sessionID, requestID);
      if (this.#reserved.has(requestID)) {
        throw fault("busy", "permission-reply-in-progress");
      }
      const turn = this.#turns.get(sessionID);
      const body = permissionReply(offer, input.response);
      if (!body) throw fault("invalid", "invalid-permission-response");
      this.#reserved.set(requestID, offer);
      const pending = withEffect(call, async (): Promise<
        ReplyReceipt
      > => {
        this.#requireConnection(connection, call);
        if (this.#offers.get(sessionID)?.get(requestID) !== offer) {
          return this.#closedReceipt(sessionID, requestID);
        }
        if (this.#turns.get(sessionID) !== turn) {
          throw fault("gone", "permission-no-longer-pending");
        }
        try {
          await connection.json(
            `${pathFor(sessionID)}/permission/${
              encodeURIComponent(requestID)
            }/reply`,
            call.signal,
            body,
          );
        } catch (error) {
          if (isMissing(error)) {
            if (this.#life?.connection === connection) {
              this.#resolve(sessionID, requestID, "native");
            }
            return this.#closedReceipt(sessionID, requestID);
          }
          throw error;
        }
        if (this.#life?.connection === connection) {
          this.#resolve(sessionID, requestID, "reply");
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
        if (this.#reserved.get(requestID) === offer) {
          this.#reserved.delete(requestID);
        }
      }
    },
  };

  async #listOptions(
    connection: Connection,
    sessionID: SessionID | undefined,
    signal: AbortSignal,
  ): Promise<readonly SessionOption[]> {
    const current = sessionID
      ? await this.#sessionRow(connection, sessionID, signal)
      : {};
    const where = {
      "location[directory]":
        text(parseJsonRecord(current.location).directory) ??
          processSettings(this.context.settings, this.#home()).cwd,
    };
    await connection.json(queryURL("/api/location", where), signal);
    const [agents, models, providers] = await Promise.all([
      connection.json(queryURL("/api/agent", where), signal),
      connection.json(queryURL("/api/model", where), signal),
      connection.json(queryURL("/api/provider", where), signal),
    ]);
    const providerNames = new Map(
      rows(providers.data).map((row) => [text(row.id), text(row.name)]),
    );
    const mode = rows(agents.data).flatMap((row) => {
      const id = text(row.id ?? row.name);
      return id ? [{ id, label: text(row.name) ?? id }] : [];
    });
    const model = rows(models.data).flatMap((row) => {
      const id = modelOption(row);
      if (!id) return [];
      const group = providerNames.get(text(row.providerID));
      return [{ id, label: text(row.name) ?? id, group }];
    });
    return [
      {
        key: "mode",
        label: "Mode",
        kind: "select",
        value: text(current.agent) ?? mode[0]?.id ?? "",
        choices: mode,
      },
      {
        key: "model",
        label: "Model",
        kind: "select",
        value: modelOption(current.model) ?? model[0]?.id ?? "",
        choices: model,
      },
    ];
  }

  readonly options: OptionCapability = {
    list: async (sessionID, call) => {
      const connection = this.#opened(call);
      const asOf = this.context.sink.seq;
      try {
        const options = await this.#listOptions(
          connection,
          sessionID,
          call.signal,
        );
        this.#requireConnection(connection, call);
        return { options, asOf };
      } catch (error) {
        throw readError(error, call.signal);
      }
    },
    set: ({ sessionID, options: input }, call) => {
      const connection = this.#opened(call);
      const changes = Object.entries(input).map(([key, value]) => {
        if (typeof value !== "string" || !value) {
          throw fault("invalid", "invalid-option-value");
        }
        if (key === "mode") return { path: "agent", body: { agent: value } };
        if (key === "model") {
          return { path: "model", body: { model: optionModel(value) } };
        }
        throw fault("unsupported", "unknown-session-option");
      });
      return withEffect(call, async () => {
        let applied = false;
        try {
          for (const { path, body } of changes) {
            this.#requireConnection(connection, call);
            await connection.json(
              `${pathFor(sessionID)}/${path}`,
              call.signal,
              body,
            );
            applied = true;
          }
          const options = await this.#listOptions(
            connection,
            sessionID,
            call.signal,
          );
          this.#requireConnection(connection, call);
          this.#emit({ type: "options.updated", sessionID, options });
          return { applied: optionValues(options, Object.keys(input)) };
        } catch (error) {
          throw applied ? afterEffect(error) : error;
        }
      });
    },
  };

  readonly hooks: HookControlCapability = {
    manifest: (call) => {
      this.#opened(call);
      return Promise.resolve(hookManifest);
    },
    configure: async (subscriptions, call) => {
      this.#opened(call);
      const apply = this.#life!.hooks.prepare(subscriptions);
      await withEffect(call, () => Promise.resolve(apply()));
    },
  };

  #runningTurn(sessionID: SessionID): TurnID | undefined {
    const turn = this.#turns.get(sessionID);
    return turn?.running ? turn.admission?.turnID : undefined;
  }

  #observeHooks(frame: NativeEvent) {
    const native = this.#life?.observer.observe(frame);
    if (!native) return;
    const { hook, subject } = native;
    const turnID = subject.sessionID && this.#runningTurn(subject.sessionID);
    this.#life?.hooks.observe(hook, { ...subject, turnID });
  }

  #nativeEvent(frame: NativeEvent) {
    this.#observeHooks(frame);
    const sessionID = text(frame.data.sessionID) as SessionID | undefined;
    if (!sessionID) return;
    const connection = this.#life?.connection;
    const turn = this.#turns.get(sessionID);
    switch (frame.type) {
      case "permission.asked": {
        if (!connection) return;
        this.#receiveOffer(
          connection,
          nativeOffer(frame.data, connection.runtimeID),
          frame.data,
        );
        return;
      }
      case "permission.replied": {
        const requestID = id(frame.data.requestID) as RequestID;
        const ended = this.#life?.gate.cancel((held) => held.id === requestID);
        for (const offer of ended ?? []) this.#conclude(offer, "native");
        this.#resolve(sessionID, requestID, "native");
        return;
      }
      case "session.tool.input.started": {
        const name = text(frame.data.name);
        if (name) {
          const names = this.#toolNames.get(sessionID) ?? new Map();
          names.set(id(frame.data.id) as TaskID, name);
          this.#toolNames.set(sessionID, names);
        }
        break;
      }
      case "session.tool.called":
      case "session.tool.success":
      case "session.tool.failed":
        if (connection) {
          this.#nativeTask(sessionID, connection.runtimeID, frame);
        }
        break;
      case "session.inbox.enqueued":
        if (
          turn?.writeAttempted &&
          inboxCorrelation(parseJsonRecord(frame.data.item)) ===
            turn.correlation
        ) {
          this.#admit(
            sessionID,
            turn.correlation,
            id(frame.data.inboxID) as MessageID,
          );
        }
        break;
      case "session.inbox.cancelled":
        if (turn?.admission?.messageID === frame.data.inboxID) {
          this.#end(sessionID, "interrupted", "withdrawn");
        }
        break;
      case "session.inbox.delivered": {
        // The input of a recovered turn was written before this start.
        if (turn) {
          const messageID = id(frame.data.inboxID) as MessageID;
          turn.delivered.add(messageID);
          if (turn.admission?.messageID === messageID) turn.running = true;
        }
        return;
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        const outcome = frame.type.endsWith(".succeeded")
          ? "completed"
          : frame.type.endsWith(".failed")
          ? "failed"
          : "interrupted";
        if (outcome !== "completed") {
          const ended = this.#life?.gate.cancel((held) =>
            held.sessionID === sessionID
          );
          for (const offer of ended ?? []) this.#conclude(offer, "cancelled");
        }
        if (turn?.running) this.#end(sessionID, outcome);
        else this.#finishTasks(sessionID, outcome);
        return;
      }
      case "session.revert.committed":
        this.#transcript(sessionID).invalidate("revert", true);
        return;
      case "session.compacted":
        this.#transcript(sessionID).invalidate("compaction", true);
        return;
    }
    this.#transcript(sessionID).accept(frame);
  }

  #nativeTask(sessionID: SessionID, runtimeID: string, frame: NativeEvent) {
    const taskID = id(frame.data.id) as TaskID;
    if (frame.type === "session.tool.called") {
      const previous = this.#openTasks.get(sessionID) ?? new Set();
      previous.add(taskID);
      this.#openTasks.set(sessionID, previous);
      this.#emit({
        type: "task.upsert",
        task: {
          id: taskID,
          sessionID,
          runtimeID,
          title: this.#toolNames.get(sessionID)?.get(taskID) ?? "tool",
          status: "running",
          lifetime: "runtime",
        },
      });
    } else {
      this.#openTasks.get(sessionID)?.delete(taskID);
      this.#toolNames.get(sessionID)?.delete(taskID);
      const result = toolResult(
        frame.data,
        frame.type.endsWith(".failed") ? "failed" : "completed",
      );
      this.#emit({
        type: "task.ended",
        taskID,
        sessionID,
        status: result.status === "failed" ? "failed" : "completed",
      });
    }
  }
}

/** `host` is the package-local seam that tests wrap to observe or fault the transport. */
export function createOpenCodeV2Prototype(
  { host: hostFor = hostForSettings }: { readonly host?: HostFactory } = {},
): AdapterRegistration {
  return {
    apiVersion: 1,
    kind: "opencode-v2-prototype",
    displayName: "OpenCode V2 prototype",
    description: "Private HTTP and SSE adapter for an OpenCode V2 server.",
    async check(settings, signal) {
      try {
        const host = await hostFor(settings);
        const { binary, cwd, env } = processSettings(settings, host.home);
        const found = await host.process.which(binary, signal);
        if (!found.path) {
          return { status: "missing", reason: "Executable not found" };
        }
        const limit = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
        const child = await host.process.pipe({
          command: found.path,
          args: ["--version"],
          cwd,
          env: { ...env, OPENCODE_DB: ":memory:" },
          stderr: "discard",
        }, limit);
        try {
          let runtimeVersion: string | undefined;
          await lines(child.stdout, (line) => {
            if (/^(?:opencode v)?2\.\d+\.\d+$/.test(line.trim())) {
              runtimeVersion = line.trim().replace(/^opencode v/, "");
            }
          }, limit);
          limit.throwIfAborted();
          const exit = await child.exited;
          if (exit.kind === "exited" && exit.code === 0 && runtimeVersion) {
            return { status: "present", runtimeVersion };
          }
          return {
            status: "unknown",
            reason: "Version probe did not identify a V2 executable",
          };
        } finally {
          await child.close();
        }
      } catch {
        return { status: "unknown", reason: "Could not probe the executable" };
      }
    },
    create: (context) => new V2Adapter(context, hostFor),
  };
}

export const openCodeV2Prototype: AdapterRegistration =
  createOpenCodeV2Prototype();
