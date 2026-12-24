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
  type MessageID,
  type MessageQuery,
  type ReadCall,
  type ReplyReceipt,
  type RequestID,
  type RequestOffer,
  type RequestReplyInput,
  type RequestResponse,
  type SessionCapabilities,
  type SessionCreateInput,
  type SessionID,
  type SessionListQuery,
  type SessionOption,
  type SessionSummary,
  type TaskID,
  type TurnAbortInput,
  type TurnAdmission,
  type TurnID,
  type TurnSendInput,
  type WatchID,
  withAdapterEffect,
  type WorkspaceRef,
} from "@otk/adapter";
import {
  createLocalLifetime,
  type HostFactory,
  hostForSettings,
  type LocalLifetime,
} from "@otk/harness-local";
import { parseJsonRecord } from "@otk/json";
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

function createAdmission(
  correlation: CorrelationID,
  messageID: MessageID,
): TurnAdmission & { readonly turnID: TurnID } {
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

/** A native permission; one that names no action is left to a human. */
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
    automation: "allowed",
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

interface LiveTurn {
  readonly correlation: CorrelationID;
  admission?: ReturnType<typeof createAdmission>;
  postSettled: boolean;
  writeAttempted: boolean;
  running: boolean;
  readonly delivered: Set<MessageID>;
}

type Outcome = "completed" | "interrupted" | "failed";

/** Methods this adapter implements, reported by every start. */
const capabilities: SessionCapabilities = {
  sessions: { list: true, get: true, create: true, messages: true },
  transcripts: { watch: true, unwatch: true },
  turns: { send: true, lookup: true, abort: true },
  requests: { list: true, reply: true },
  options: { list: true, set: true },
};

interface Lifetime {
  readonly startToken: string;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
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
    Map<CorrelationID, TurnAdmission>
  >();

  constructor(
    readonly context: AdapterContext,
    readonly hostFor: HostFactory,
  ) {}

  #emit(event: AdapterEvent) {
    const life = this.#life;
    if (life && !life.signal.aborted) this.context.sink.emit(event);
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
    const life: Lifetime = this.#life = {
      startToken: call.startToken,
      controller,
      signal: controller.signal,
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

  readonly sessions = {
    list: async (query: SessionListQuery | undefined, call: ReadCall) => {
      const connection = this.#opened(call);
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
          authority: nextCursor ? "partial" as const : "complete" as const,
        };
      } catch (error) {
        throw readError(error, call.signal);
      }
    },
    get: async (sessionID: SessionID, call: ReadCall) => {
      const connection = this.#opened(call);
      try {
        const session = this.#summary(
          await this.#sessionRow(connection, sessionID, call.signal),
        );
        this.#requireConnection(connection, call);
        return { session, authority: "live" as const };
      } catch (error) {
        if (isMissing(error)) {
          return { session: null, authority: "live" as const };
        }
        throw readError(error, call.signal);
      }
    },
    create: (input: SessionCreateInput, call: AdapterCall) => {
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
      const pending = withAdapterEffect(call, async () => {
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
    messages: async (query: MessageQuery, call: ReadCall) => {
      const connection = this.#opened(call);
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

  readonly transcripts = {
    watch: async (sessionID: SessionID, call: ReadCall) => {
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
    unwatch: (sessionID: SessionID, watchID: WatchID, call: ReadCall) => {
      this.#opened(call);
      this.#transcripts.get(sessionID)?.cancel(watchID);
      return Promise.resolve();
    },
  };

  #remember(sessionID: SessionID, admission: TurnAdmission) {
    const entries = this.#deliveries.get(sessionID) ?? new Map();
    entries.set(admission.correlation, admission);
    this.#deliveries.set(sessionID, entries);
  }

  #admit(
    sessionID: SessionID,
    correlation: CorrelationID,
    messageID: MessageID,
  ) {
    const recorded = this.#deliveries.get(sessionID)?.get(correlation);
    if (recorded) return recorded;
    const admission = createAdmission(correlation, messageID);
    this.#remember(sessionID, admission);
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

  #end(sessionID: SessionID, outcome: Outcome) {
    this.#finishTasks(sessionID, outcome);
    const turn = this.#turns.get(sessionID);
    if (!turn) return;
    this.#turns.delete(sessionID);
    if (!turn.admission) return;
    this.#remember(sessionID, { ...turn.admission, disposition: "handled" });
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
  ): Promise<
    { messageID: MessageID; delivered: boolean; createdAt?: number } | undefined
  > {
    const path = pathFor(sessionID);
    const inbox = await connection.json(`${path}/inbox`, signal);
    const queued = responseRows(inbox).find((row) =>
      inboxCorrelation(row) === correlation
    );
    if (queued) {
      return { messageID: id(queued.id) as MessageID, delivered: false };
    }
    let cursor: string | undefined;
    const visited = new Set<string>();
    do {
      const page = await connection.json(
        queryURL(`${path}/message`, { limit: inputSearchSize, cursor }),
        signal,
      );
      const delivered = responseRows(page).find((row) =>
        row.type === "user" && inputCorrelation(row.metadata) === correlation
      );
      if (delivered) {
        return {
          messageID: id(delivered.id) as MessageID,
          delivered: true,
          createdAt: number(parseJsonRecord(delivered.time).created),
        };
      }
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
  ): Promise<DeliveryEvidence> {
    const turn = this.#turns.get(sessionID);
    const input = await this.#findInput(
      connection,
      sessionID,
      correlation,
      call.signal,
    );
    this.#requireConnection(connection, call);
    const remembered = this.#deliveries.get(sessionID)?.get(correlation);
    if (remembered?.disposition === "handled") {
      return { state: "accepted", admission: remembered };
    }
    if (input) {
      let terminal: Outcome | undefined;
      if (input.delivered && input.createdAt !== undefined) {
        const session = await this.#sessionRow(
          connection,
          sessionID,
          call.signal,
        );
        this.#requireConnection(connection, call);
        const time = parseJsonRecord(session.time);
        const idle = number(time.idle);
        if (
          idle !== undefined && idle >= input.createdAt &&
          idle >= (number(time.busy) ?? idle)
        ) {
          terminal =
            session.outcome === "failed" || session.outcome === "interrupted"
              ? session.outcome
              : session.outcome === "succeeded"
              ? "completed"
              : undefined;
        }
      }
      if (
        input.delivered && this.#turns.get(sessionID) === turn &&
        turn?.correlation === correlation
      ) {
        turn.delivered.add(input.messageID);
        turn.running = true;
      }
      const admission = this.#admit(sessionID, correlation, input.messageID);
      if (
        terminal && this.#turns.get(sessionID) === turn &&
        turn?.correlation === correlation
      ) {
        this.#end(sessionID, terminal);
      }
      if (terminal) {
        this.#remember(sessionID, { ...admission, disposition: "handled" });
      }
      return {
        state: "accepted",
        admission: this.#deliveries.get(sessionID)!.get(correlation)!,
      };
    }
    if (remembered) return { state: "accepted", admission: remembered };
    if (this.#turns.get(sessionID)?.correlation === correlation) {
      if (!turn?.postSettled || this.#turns.get(sessionID) !== turn) {
        return { state: "unknown" };
      }
      this.#turns.delete(sessionID);
    }
    return { state: "not-accepted" };
  }

  readonly turns = {
    send: async (input: TurnSendInput, call: AdapterCall) => {
      const connection = this.#opened(call);
      const { sessionID, correlation } = input;
      if (Object.keys(input.options ?? {}).length) {
        throw fault("unsupported", "send-options-not-supported");
      }
      const active = this.#turns.get(sessionID);
      const old = this.#deliveries.get(sessionID)?.get(correlation);
      if (old && active?.correlation !== correlation) return old;
      if (active?.correlation === correlation) {
        const evidence = await this.#recoverInput(
          connection,
          sessionID,
          correlation,
          call,
        );
        if (evidence.state === "accepted") return evidence.admission;
        if (evidence.state === "not-accepted") {
          return { correlation, disposition: "not-accepted" };
        }
      }
      if (active) {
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
        if (evidence.state === "accepted") {
          return evidence.admission;
        }
        return await withAdapterEffect(call, async () => {
          this.#requireConnection(connection, call);
          if (this.#turns.get(sessionID) !== turn) {
            throw fault("unavailable", "native-runtime-changed");
          }
          turn.writeAttempted = true;
          const response = await connection.json(
            `${pathFor(sessionID)}/prompt`,
            call.signal,
            {
              metadata: { "otk.adapter.correlation": correlation },
              text: input.text,
              files: input.files?.map((file) => ({
                uri: file.uri,
                name: file.name,
              })),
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
      sessionID: SessionID,
      correlation: CorrelationID,
      call: ReadCall,
    ): Promise<DeliveryEvidence> => {
      const connection = this.#opened(call);
      const old = this.#deliveries.get(sessionID)?.get(correlation);
      if (old && this.#turns.get(sessionID)?.correlation !== correlation) {
        return { state: "accepted", admission: old };
      }
      try {
        return await this.#recoverInput(
          connection,
          sessionID,
          correlation,
          call,
        );
      } catch (error) {
        if (
          old && this.#life?.connection === connection && !call.signal.aborted
        ) {
          return { state: "accepted", admission: old };
        }
        if (
          isMissing(error) && !call.signal.aborted &&
          this.#life?.connection === connection
        ) {
          return { state: "not-accepted" };
        }
        throw readError(error, call.signal);
      }
    },
    abort: (input: TurnAbortInput, call: AdapterCall) => {
      const connection = this.#opened(call);
      const turn = this.#turns.get(input.sessionID);
      if (
        !turn?.admission ||
        (input.turnID && input.turnID !== turn.admission.turnID)
      ) {
        return Promise.resolve({ confirmed: false });
      }
      return withAdapterEffect(call, async () => {
        this.#requireConnection(connection, call);
        if (this.#turns.get(input.sessionID) !== turn) {
          return { confirmed: false };
        }
        const response = await connection.json(
          `${pathFor(input.sessionID)}/interrupt`,
          call.signal,
          {},
        );
        return { confirmed: response.interrupted === true };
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

  #resolve(sessionID: SessionID, requestID: RequestID, by: "reply" | "native") {
    this.#offerVersions.set(requestID, ++this.#offerVersion);
    if (this.#offers.get(sessionID)?.delete(requestID)) {
      this.#closed.set(requestID, {
        sessionID,
        receipt: { status: "already-resolved" },
      });
      this.#emit({ type: "request.resolved", sessionID, requestID, by });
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

  readonly requests = {
    list: async (sessionID: SessionID | undefined, call: ReadCall) => {
      const connection = this.#opened(call);
      const path = sessionID
        ? `${pathFor(sessionID)}/permission`
        : "/api/permission/request";
      const version = this.#offerVersion;
      try {
        const response = await connection.json(path, call.signal);
        this.#requireConnection(connection, call);
        const items = responseRows(response).map((row) =>
          nativeOffer(row, connection.runtimeID)
        );
        const current = new Map<RequestID, RequestOffer>();
        for (const offer of items) {
          if ((this.#offerVersions.get(offer.id) ?? 0) <= version) {
            this.#upsertOffer(offer);
          }
          const found = this.#offers.get(offer.sessionID)?.get(offer.id);
          if (found) current.set(found.id, found);
        }
        for (const [id, offers] of this.#offers) {
          if (sessionID !== undefined && id !== sessionID) continue;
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
        return { items: [...current.values()], authority: "complete" as const };
      } catch (error) {
        throw readError(error, call.signal);
      }
    },
    reply: async (
      input: RequestReplyInput,
      call: AdapterCall,
    ): Promise<ReplyReceipt> => {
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
      const pending = withAdapterEffect(call, async (): Promise<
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

  readonly options = {
    list: async (sessionID: SessionID | undefined, call: ReadCall) => {
      const connection = this.#opened(call);
      try {
        const options = await this.#listOptions(
          connection,
          sessionID,
          call.signal,
        );
        this.#requireConnection(connection, call);
        return options;
      } catch (error) {
        throw readError(error, call.signal);
      }
    },
    set: (sessionID: SessionID, input: OptionValues, call: AdapterCall) => {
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
      return withAdapterEffect(call, async () => {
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
          return options;
        } catch (error) {
          if (
            applied && error instanceof AdapterError && error.effect === "none"
          ) {
            throw fault(error.category, error.code, "applied");
          }
          throw error;
        }
      });
    },
  };

  #nativeEvent(frame: NativeEvent) {
    const sessionID = text(frame.data.sessionID) as SessionID | undefined;
    if (!sessionID) return;
    const connection = this.#life?.connection;
    const turn = this.#turns.get(sessionID);
    switch (frame.type) {
      case "permission.asked": {
        if (!connection) return;
        this.#upsertOffer(nativeOffer(frame.data, connection.runtimeID));
        return;
      }
      case "permission.replied":
        this.#resolve(
          sessionID,
          id(frame.data.requestID) as RequestID,
          "native",
        );
        return;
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
