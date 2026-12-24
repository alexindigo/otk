// SPDX-License-Identifier: LGPL-3.0-only
import type {
  OptionCapability,
  QuotaCapability,
  RequestCapability,
  SessionStoreCapability,
  TaskCapability,
} from "./capabilities.ts";
import type { AdapterEvent, EventEnvelope } from "./events.ts";
import type {
  AuthStatus,
  MessageFact,
  PartFact,
  QuotaWindow,
  RequestOffer,
  SessionCapabilities,
  SessionOption,
  SessionSummary,
  TaskFact,
  TurnFact,
} from "./facts.ts";
import type { HookManifest } from "./hooks.ts";
import type {
  MessageID,
  PartID,
  RequestID,
  SessionID,
  TaskID,
  TurnID,
  WatchID,
} from "./ids.ts";
import {
  endedByRestart,
  expiresOnRestart,
  isHistoryRewrite,
  isOwnedByTurn,
  isRuntimeOwned,
} from "./lifetimes.ts";
import { isOpenTaskStatus, turnTaskStatus } from "./task-status.ts";
import {
  changedAfter,
  eventKey,
  eventSession,
  optionsKey,
  quotaKey,
  requestKey,
  sessionKey,
  stamp,
  taskKey,
} from "./watermarks.ts";

type Event<Type extends AdapterEvent["type"]> = Extract<
  AdapterEvent,
  { type: Type }
>;
type TranscriptEvent = Event<
  | "transcript.reset"
  | "transcript.invalid"
  | "message.upsert"
  | "message.remove"
  | "part.upsert"
  | "part.delta"
  | "part.final"
>;

interface PartProjection {
  readonly revision: number;
  readonly final: boolean;
  readonly fact: PartFact;
}

interface MessageProjection {
  readonly fact: MessageFact;
  readonly parts: ReadonlyMap<PartID, PartProjection>;
}

export interface TranscriptProjection {
  readonly watchID: WatchID;
  readonly watchSeq: number;
  readonly historyRevision: string;
  readonly coverage: "complete" | "tail";
  readonly consistency: "cut" | "reconcile";
  readonly olderCursor?: string;
  readonly needsRewatch: boolean;
  readonly messages: ReadonlyMap<MessageID, MessageProjection>;
}

/** How a request ended; `request` is absent when it was never offered here. */
export interface ResolvedRequest {
  readonly request?: RequestOffer;
  readonly by: Event<"request.resolved">["by"];
  readonly reason?: string;
}

/**
 * How far this start's state is known, as sequences. Marks outlive what they
 * name, so an older pull cannot bring it back.
 */
export interface PullWatermarks {
  /** Per entity: its last event, or the later pull that last changed it. */
  readonly entities: ReadonlyMap<string, number>;
  /** Per session: the last event or pull that named it in any way. */
  readonly sessions: ReadonlyMap<SessionID, number>;
}

export interface AdapterProjection {
  readonly startToken: string;
  readonly seq: number;
  readonly status?: Event<"status">;
  readonly auth?: AuthStatus;
  readonly quota: readonly QuotaWindow[];
  /** The latest reported manifest, with hook names OTK does not know. */
  readonly hooks?: HookManifest;
  readonly runtimeID?: string;
  readonly sessionRuntimes: ReadonlyMap<SessionID, string>;
  readonly retiredRuntimes: ReadonlySet<string>;
  readonly retiredSessionRuntimes: ReadonlyMap<SessionID, ReadonlySet<string>>;
  readonly sessions: ReadonlyMap<SessionID, SessionSummary>;
  readonly transcripts: ReadonlyMap<SessionID, TranscriptProjection>;
  /** Requests that still wait for an answer. */
  readonly requests: ReadonlyMap<
    SessionID,
    ReadonlyMap<RequestID, RequestOffer>
  >;
  /**
   * Requests that ended, including those that expired with their owner or went
   * missing from a complete inventory.
   */
  readonly resolvedRequests: ReadonlyMap<
    SessionID,
    ReadonlyMap<RequestID, ResolvedRequest>
  >;
  readonly tasks: ReadonlyMap<SessionID, ReadonlyMap<TaskID, TaskFact>>;
  readonly turns: ReadonlyMap<SessionID, ReadonlyMap<TurnID, TurnFact>>;
  readonly endedTurns: ReadonlyMap<
    SessionID,
    ReadonlyMap<TurnID, Event<"turn.ended">>
  >;
  readonly options: ReadonlyMap<
    SessionID | undefined,
    readonly SessionOption[]
  >;
  readonly capabilities: ReadonlyMap<
    SessionID | undefined,
    SessionCapabilities
  >;
  readonly watermarks: PullWatermarks;
}

function set<Key, Value>(
  map: ReadonlyMap<Key, Value>,
  key: Key,
  value: Value,
): Map<Key, Value> {
  return new Map(map).set(key, value);
}

function remove<Key, Value>(
  map: ReadonlyMap<Key, Value>,
  key: Key,
): ReadonlyMap<Key, Value> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

function updateSession<Key, Value>(
  rows: ReadonlyMap<SessionID, ReadonlyMap<Key, Value>>,
  id: SessionID,
  update: (previous: ReadonlyMap<Key, Value>) => ReadonlyMap<Key, Value>,
): ReadonlyMap<SessionID, ReadonlyMap<Key, Value>> {
  return set(rows, id, update(rows.get(id) ?? new Map()));
}

function projectPart(part: PartFact): PartFact {
  switch (part.kind) {
    case "text":
    case "reasoning":
    case "file":
    case "plan":
    case "compaction":
    case "tool":
    case "unknown":
      return part;
    default: {
      const extra = part as { readonly id: PartID; readonly kind: string };
      return {
        id: extra.id,
        kind: "unknown",
        nativeKind: extra.kind,
        payload: part,
      };
    }
  }
}

/** Requests of a kind this package does not know stay visible, for a human. */
function projectOffer(offer: RequestOffer): RequestOffer {
  switch (offer.kind) {
    case "approval":
    case "question":
    case "form":
      return offer;
    case "unknown":
      return { ...offer, automation: "human-only" };
    default: {
      const extra = offer as RequestOffer & { readonly kind: string };
      return {
        id: extra.id,
        sessionID: extra.sessionID,
        turnID: extra.turnID,
        runtimeID: extra.runtimeID,
        lifetime: extra.lifetime,
        automation: "human-only",
        createdAt: extra.createdAt,
        expiresAt: extra.expiresAt,
        title: extra.title,
        description: extra.description,
        kind: "unknown",
        nativeKind: extra.kind,
        payload: offer,
      };
    }
  }
}

type Requests = Pick<AdapterProjection, "requests" | "resolvedRequests">;

function resolveRequest(
  { requests, resolvedRequests }: Requests,
  sessionID: SessionID,
  requestID: RequestID,
  resolution: Omit<ResolvedRequest, "request">,
): Requests {
  const request = requests.get(sessionID)?.get(requestID) ??
    resolvedRequests.get(sessionID)?.get(requestID)?.request;
  return {
    requests: updateSession(
      requests,
      sessionID,
      (pending) => remove(pending, requestID),
    ),
    resolvedRequests: updateSession(
      resolvedRequests,
      sessionID,
      (resolved) => set(resolved, requestID, { request, ...resolution }),
    ),
  };
}

/**
 * A pending request that a complete inventory leaves out ended without anybody
 * saying how. It stays visible as lost until an event tells or it is offered
 * again.
 */
function loseRequest(
  state: AdapterProjection,
  { sessionID, id }: RequestOffer,
): AdapterProjection {
  return {
    ...state,
    ...resolveRequest(state, sessionID, id, {
      by: "lost",
      reason: "absent-from-inventory",
    }),
  };
}

/** Resolves a session's pending requests that lost their owner as expired. */
function expireRequests(
  rows: Requests,
  sessionID: SessionID,
  reason: string,
  expires: (request: RequestOffer) => boolean,
): Requests {
  for (const [id, request] of rows.requests.get(sessionID) ?? []) {
    if (expires(request)) {
      rows = resolveRequest(rows, sessionID, id, { by: "expired", reason });
    }
  }
  return rows;
}

function projectMessage(
  fact: MessageFact,
  old?: MessageProjection,
): MessageProjection {
  const parts = fact.parts.map(projectPart);
  const projected = new Map(parts.map((part) => [
    part.id,
    { revision: 0, final: false, fact: part },
  ]));
  for (const [id, part] of old?.parts ?? []) {
    if (part.revision > 0) projected.set(id, part);
  }
  return withParts({ fact, parts: projected }, projected);
}

function withParts(
  message: MessageProjection,
  parts: ReadonlyMap<PartID, PartProjection>,
): MessageProjection {
  return {
    fact: {
      ...message.fact,
      parts: [...parts.values()].map((part) => part.fact),
    },
    parts,
  };
}

function applyDelta(
  part: PartProjection | undefined,
  event: Event<"part.delta">,
): PartProjection | undefined {
  if (
    !part || part.final || part.revision !== event.baseRevision ||
    event.revision !== part.revision + 1
  ) {
    return;
  }
  const fact = part.fact;
  if (fact.kind === event.field && fact.text.length === event.offset) {
    return {
      ...part,
      revision: event.revision,
      fact: { ...fact, text: fact.text + event.text },
    };
  }
  if (fact.kind === "tool" && event.field === "tool.output") {
    const output = fact.output ?? "";
    if (output.length === event.offset) {
      return {
        ...part,
        revision: event.revision,
        fact: { ...fact, output: output + event.text },
      };
    }
  }
}

function applyPart(
  transcript: TranscriptProjection,
  event: Event<"part.upsert" | "part.delta" | "part.final">,
): TranscriptProjection {
  const message = transcript.messages.get(event.messageID);
  if (!message) return { ...transcript, needsRewatch: true };
  const id = event.type === "part.upsert" ? event.part.id : event.partID;
  const before = message.parts.get(id);
  if (
    event.type !== "part.delta" && before && event.revision <= before.revision
  ) return transcript;
  const after = event.type === "part.delta"
    ? applyDelta(before, event)
    : event.part.id === id
    ? {
      revision: event.revision,
      final: event.type === "part.final" || before?.final === true,
      fact: projectPart(event.part),
    }
    : undefined;
  if (!after) return { ...transcript, needsRewatch: true };
  return {
    ...transcript,
    messages: set(
      transcript.messages,
      event.messageID,
      withParts(message, set(message.parts, id, after)),
    ),
  };
}

function applyTranscript(
  transcripts: AdapterProjection["transcripts"],
  event: TranscriptEvent,
  seq: number,
): AdapterProjection["transcripts"] {
  const id = event.sessionID;
  if (event.type === "transcript.reset") {
    return set(transcripts, id, {
      watchID: event.watchID,
      watchSeq: seq,
      historyRevision: event.historyRevision,
      coverage: event.coverage,
      olderCursor: event.olderCursor,
      consistency: event.consistency,
      needsRewatch: false,
      messages: new Map(
        event.messages.map((fact) => [fact.id, projectMessage(fact)]),
      ),
    });
  }
  const current = transcripts.get(id);
  if (!current || seq <= current.watchSeq) return transcripts;
  if (event.type === "transcript.invalid") {
    return set(transcripts, id, {
      ...current,
      needsRewatch: true,
      historyRevision: event.historyRevision,
    });
  }
  if (current.needsRewatch) return transcripts;
  if (event.type === "message.upsert") {
    const old = current.messages.get(event.message.id);
    const message = event.mode === "metadata"
      ? {
        fact: { ...event.message, parts: old?.fact.parts ?? [] },
        parts: old?.parts ?? new Map(),
      }
      : projectMessage(event.message, old);
    return set(transcripts, id, {
      ...current,
      messages: set(current.messages, event.message.id, message),
    });
  }
  if (event.type === "message.remove") {
    return set(transcripts, id, {
      ...current,
      messages: remove(current.messages, event.messageID),
    });
  }
  return set(transcripts, id, applyPart(current, event));
}

function applyRestart(
  state: AdapterProjection,
  event: Event<"runtime.restarted">,
): AdapterProjection {
  const sessionID = event.scope === "instance"
    ? undefined
    : event.scope.sessionID;
  const matches = (id: SessionID) =>
    sessionID === undefined || sessionID === id;
  const retired = new Set(
    sessionID === undefined
      ? state.retiredRuntimes
      : state.retiredSessionRuntimes.get(sessionID),
  );
  function retire(id?: string) {
    if (id !== undefined && endedByRestart(id, event)) retired.add(id);
  }
  retire(event.previousRuntimeID);
  if (sessionID === undefined) {
    retire(state.runtimeID);
    for (const runtime of state.sessionRuntimes.values()) retire(runtime);
  } else {
    retire(state.sessionRuntimes.get(sessionID));
  }
  let rows: Requests = state;
  for (const [id, entries] of state.requests) {
    if (!matches(id)) continue;
    for (const request of entries.values()) {
      if (expiresOnRestart(request, event)) retire(request.runtimeID);
    }
    rows = expireRequests(
      rows,
      id,
      "runtime-restarted",
      (request) => expiresOnRestart(request, event),
    );
  }
  let tasks = state.tasks;
  for (const [id, entries] of state.tasks) {
    if (!matches(id)) continue;
    const next = new Map(entries);
    for (const [taskID, task] of entries) {
      if (!expiresOnRestart(task, event)) continue;
      retire(task.runtimeID);
      if (isOpenTask(task)) {
        next.set(taskID, { ...task, status: "interrupted" });
      }
    }
    tasks = set(tasks, id, next);
  }
  return {
    ...state,
    requests: rows.requests,
    resolvedRequests: rows.resolvedRequests,
    tasks,
    runtimeID: sessionID === undefined ? event.runtimeID : state.runtimeID,
    sessionRuntimes: sessionID === undefined
      ? new Map(
        [...state.sessionRuntimes].filter(([, id]) =>
          !endedByRestart(id, event)
        ),
      )
      : set(state.sessionRuntimes, sessionID, event.runtimeID),
    retiredRuntimes: sessionID === undefined ? retired : state.retiredRuntimes,
    retiredSessionRuntimes: sessionID === undefined
      ? state.retiredSessionRuntimes
      : set(state.retiredSessionRuntimes, sessionID, retired),
  };
}

function isOpenTask(task: TaskFact): boolean {
  return isOpenTaskStatus(task.status);
}

function settleTurnTasks(
  tasks: AdapterProjection["tasks"],
  event: Event<"turn.ended">,
): AdapterProjection["tasks"] {
  const entries = tasks.get(event.sessionID);
  if (!entries) return tasks;
  const status = turnTaskStatus(event.outcome);
  const updated = new Map(entries);
  for (const [id, task] of entries) {
    if (isOwnedByTurn(task, event.turnID) && isOpenTask(task)) {
      updated.set(id, { ...task, status });
    }
  }
  return set(tasks, event.sessionID, updated);
}

function isRetiredRuntime(
  state: AdapterProjection,
  sessionID: SessionID | undefined,
  runtimeID: string | undefined,
): boolean {
  if (runtimeID === undefined) return false;
  return state.retiredRuntimes.has(runtimeID) ||
    (sessionID !== undefined &&
      state.retiredSessionRuntimes.get(sessionID)?.has(runtimeID) === true);
}

/** Whether a request or task belongs to a runtime that a restart ended. */
function hasRetiredOwner(
  state: AdapterProjection,
  item: RequestOffer | TaskFact,
): boolean {
  return isRuntimeOwned(item) &&
    isRetiredRuntime(state, item.sessionID, item.runtimeID);
}

function isRetired(state: AdapterProjection, envelope: EventEnvelope): boolean {
  const { event } = envelope;
  const sessionID = eventSession(event);
  if (isRetiredRuntime(state, sessionID, envelope.runtimeID)) return true;
  if (event.type === "runtime.restarted") {
    return isRetiredRuntime(state, sessionID, event.runtimeID);
  }
  if (event.type === "request.upsert") {
    return hasRetiredOwner(state, event.request);
  }
  return event.type === "task.upsert" && hasRetiredOwner(state, event.task);
}

export function transcriptMessages(
  transcript: TranscriptProjection | undefined,
): readonly MessageFact[] {
  if (!transcript) return [];
  return [...transcript.messages.values()].map((message) => message.fact).sort(
    (left, right) => {
      if (typeof left.order === "number" && typeof right.order === "number") {
        return left.order - right.order;
      }
      const a = String(left.order);
      const b = String(right.order);
      return a < b ? -1 : a > b ? 1 : 0;
    },
  );
}

function reduce(
  state: AdapterProjection,
  envelope: EventEnvelope,
): AdapterProjection {
  if (envelope.startToken !== state.startToken || envelope.seq <= state.seq) {
    return state;
  }
  const { event, seq } = envelope;
  const next = { ...state, seq };
  if (seq !== state.seq + 1) {
    next.transcripts = new Map(
      [...state.transcripts].map((
        [id, watch],
      ) => [id, { ...watch, needsRewatch: true }]),
    );
  }
  if (isRetired(state, envelope)) return next;
  return stamp(next, reduceEvent(next, event) ?? next, seq, {
    keys: [eventKey(event)],
    sessionID: eventSession(event),
  });
}

function putSession(
  state: AdapterProjection,
  session: SessionSummary,
): AdapterProjection {
  return { ...state, sessions: set(state.sessions, session.id, session) };
}

function removeSession(
  state: AdapterProjection,
  id: SessionID,
): AdapterProjection {
  return {
    ...state,
    sessions: remove(state.sessions, id),
    transcripts: remove(state.transcripts, id),
    requests: remove(state.requests, id),
    resolvedRequests: remove(state.resolvedRequests, id),
    tasks: remove(state.tasks, id),
    turns: remove(state.turns, id),
    endedTurns: remove(state.endedTurns, id),
    options: remove(state.options, id),
    capabilities: remove(state.capabilities, id),
    sessionRuntimes: remove(state.sessionRuntimes, id),
    retiredSessionRuntimes: remove(state.retiredSessionRuntimes, id),
  };
}

function putRequest(
  state: AdapterProjection,
  offer: RequestOffer,
): AdapterProjection {
  const request = projectOffer(offer);
  return {
    ...state,
    requests: updateSession(
      state.requests,
      request.sessionID,
      (requests) => set(requests, request.id, request),
    ),
    resolvedRequests: updateSession(
      state.resolvedRequests,
      request.sessionID,
      (resolved) => remove(resolved, request.id),
    ),
  };
}

function putTask(state: AdapterProjection, task: TaskFact): AdapterProjection {
  return {
    ...state,
    tasks: updateSession(
      state.tasks,
      task.sessionID,
      (tasks) => set(tasks, task.id, task),
    ),
  };
}

function reduceEvent(
  next: AdapterProjection,
  event: AdapterEvent,
): AdapterProjection | undefined {
  if (event.type === "task.upsert") return putTask(next, event.task);
  switch (event.type) {
    case "session.upsert":
      return putSession(next, event.session);
    case "request.upsert":
      return putRequest(next, event.request);
    case "status":
      return { ...next, status: event };
    case "auth.updated":
      return { ...next, auth: event.status };
    case "quota.updated":
      return { ...next, quota: event.windows };
    case "hooks.updated":
      return { ...next, hooks: event.manifest };
    case "runtime.restarted":
      return applyRestart(next, event);
    case "capabilities.updated":
      return {
        ...next,
        capabilities: set(
          next.capabilities,
          event.sessionID,
          event.capabilities,
        ),
      };
    case "options.updated":
      return {
        ...next,
        options: set(next.options, event.sessionID, event.options),
      };
    case "session.remove":
      return removeSession(next, event.sessionID);
    case "turn.started":
      return {
        ...next,
        turns: updateSession(
          next.turns,
          event.sessionID,
          (turns) => set(turns, event.turn.id, event.turn),
        ),
      };
    case "turn.ended":
      return {
        ...next,
        tasks: settleTurnTasks(next.tasks, event),
        turns: updateSession(
          next.turns,
          event.sessionID,
          (turns) => remove(turns, event.turnID),
        ),
        endedTurns: updateSession(
          next.endedTurns,
          event.sessionID,
          (turns) => set(turns, event.turnID, event),
        ),
      };
    case "request.resolved":
      return {
        ...next,
        ...resolveRequest(next, event.sessionID, event.requestID, {
          by: event.by,
          reason: event.reason,
        }),
      };
    case "task.ended":
      return {
        ...next,
        tasks: updateSession(next.tasks, event.sessionID, (tasks) => {
          const task = tasks.get(event.taskID);
          return task
            ? set(tasks, task.id, { ...task, status: event.status })
            : tasks;
        }),
      };
    case "transcript.invalid": {
      const known = next.transcripts.get(event.sessionID)?.historyRevision;
      const rewritten = isHistoryRewrite(event, known);
      return {
        ...next,
        ...expireRequests(
          next,
          event.sessionID,
          event.reason,
          (request) => rewritten && request.lifetime === "message",
        ),
        transcripts: applyTranscript(next.transcripts, event, next.seq),
      };
    }
    case "transcript.reset":
    case "message.upsert":
    case "message.remove":
    case "part.upsert":
    case "part.delta":
    case "part.final":
      return {
        ...next,
        transcripts: applyTranscript(next.transcripts, event, next.seq),
      };
  }
}

type SessionsQuery = Parameters<SessionStoreCapability["list"]>[0];
type SessionsPull = Awaited<ReturnType<SessionStoreCapability["list"]>>;
type SessionPull = Awaited<ReturnType<SessionStoreCapability["get"]>>;
type RequestsPull = Awaited<ReturnType<RequestCapability["list"]>>;
type TasksPull = Awaited<ReturnType<TaskCapability["list"]>>;
type OptionsPull = Awaited<ReturnType<OptionCapability["list"]>>;
type QuotaPull = Awaited<ReturnType<QuotaCapability["list"]>>;

interface PullRows<Row> {
  key(row: Row): string;
  put(state: AdapterProjection, row: Row): AdapterProjection;
  drop(state: AdapterProjection, row: Row): AdapterProjection;
  /** Whether newer state rules out a listed row, whatever its own mark says. */
  outdated?(row: Row): boolean;
  /** Whether newer state shows that a row the pull leaves out still exists. */
  retained?(row: Row): boolean;
}

/**
 * The one watermark rule: a pull changes only what nothing newer reported on,
 * and drops only `covered` rows, those it would list if they still existed.
 */
function mergePull<Row>(
  state: AdapterProjection,
  asOf: number,
  rows: PullRows<Row>,
  listed: readonly Row[],
  covered: readonly Row[],
): AdapterProjection {
  const known = (row: Row) => changedAfter(state, rows.key(row), asOf);
  const current = listed.filter((row) => !known(row) && !rows.outdated?.(row));
  const present = new Set(listed.map(rows.key));
  const gone = covered.filter((row) =>
    !present.has(rows.key(row)) && !known(row) && !rows.retained?.(row)
  );
  const next = gone.reduce(rows.drop, current.reduce(rows.put, state));
  return stamp(state, next, asOf, { keys: current.map(rows.key) });
}

/** Whether a session ended after a pull with this `asOf` began. */
function sessionEndedAfter(
  state: AdapterProjection,
  id: SessionID,
  asOf: number,
): boolean {
  return !state.sessions.has(id) && changedAfter(state, sessionKey(id), asOf);
}

function mergeSessions(
  state: AdapterProjection,
  asOf: number,
  listed: readonly SessionSummary[],
  covered: readonly SessionSummary[],
): AdapterProjection {
  return mergePull(
    state,
    asOf,
    {
      key: ({ id }) => sessionKey(id),
      put: putSession,
      drop: (next, { id }) => removeSession(next, id),
      retained: ({ id }) => (state.watermarks.sessions.get(id) ?? 0) > asOf,
    },
    listed,
    covered,
  );
}

/** Whether a list would hold this session if it still existed. */
function coversSession(
  query: SessionsQuery,
  list: SessionsPull,
  session: SessionSummary,
): boolean {
  return list.authority === "complete" && list.nextCursor === undefined &&
    query?.cursor === undefined && query?.changedSince === undefined &&
    (query?.workspace === undefined || query.workspace === session.workspace);
}

function applySessionsList(
  state: AdapterProjection,
  startToken: string,
  query: SessionsQuery,
  list: SessionsPull,
): AdapterProjection {
  if (startToken !== state.startToken) return state;
  const covered = [...state.sessions.values()].filter((session) =>
    coversSession(query, list, session)
  );
  return mergeSessions(state, list.asOf, list.items, covered);
}

function applySessionGet(
  state: AdapterProjection,
  startToken: string,
  sessionID: SessionID,
  { session, authority, asOf }: SessionPull,
): AdapterProjection {
  if (startToken !== state.startToken) return state;
  if (session) return mergeSessions(state, asOf, [session], []);
  const known = state.sessions.get(sessionID);
  return mergeSessions(
    state,
    asOf,
    [],
    known && authority === "live" ? [known] : [],
  );
}

/** Rows a complete inventory of one session, or of all, would list. */
function coveredRows<ID, Row>(
  rows: ReadonlyMap<SessionID, ReadonlyMap<ID, Row>>,
  sessionID: SessionID | undefined,
  { authority }: Pick<RequestsPull, "authority">,
): readonly Row[] {
  if (authority !== "complete") return [];
  const sessions = sessionID === undefined
    ? [...rows.values()]
    : [rows.get(sessionID)];
  return sessions.flatMap((session) => [...session?.values() ?? []]);
}

/** Whether a listed request or task outlived its session or runtime. */
function hasEndedOwner(
  state: AdapterProjection,
  row: RequestOffer | TaskFact,
  asOf: number,
): boolean {
  return sessionEndedAfter(state, row.sessionID, asOf) ||
    hasRetiredOwner(state, row);
}

function applyRequestInventory(
  state: AdapterProjection,
  startToken: string,
  sessionID: SessionID | undefined,
  inventory: RequestsPull,
): AdapterProjection {
  if (startToken !== state.startToken) return state;
  return mergePull(
    state,
    inventory.asOf,
    {
      key: ({ id }) => requestKey(id),
      put: putRequest,
      drop: loseRequest,
      outdated: (row) => hasEndedOwner(state, row, inventory.asOf),
    },
    inventory.items,
    coveredRows(state.requests, sessionID, inventory),
  );
}

function applyTaskInventory(
  state: AdapterProjection,
  startToken: string,
  sessionID: SessionID | undefined,
  inventory: TasksPull,
): AdapterProjection {
  if (startToken !== state.startToken) return state;
  return mergePull(
    state,
    inventory.asOf,
    {
      key: ({ id }) => taskKey(id),
      put: putTask,
      drop: (next, task) => ({
        ...next,
        tasks: updateSession(
          next.tasks,
          task.sessionID,
          (tasks) => remove(tasks, task.id),
        ),
      }),
      outdated: (row) => hasEndedOwner(state, row, inventory.asOf),
    },
    inventory.items,
    coveredRows(state.tasks, sessionID, inventory),
  );
}

function applyOptionsList(
  state: AdapterProjection,
  startToken: string,
  sessionID: SessionID | undefined,
  { options, asOf }: OptionsPull,
): AdapterProjection {
  const key = optionsKey(sessionID);
  if (
    startToken !== state.startToken || changedAfter(state, key, asOf) ||
    (sessionID !== undefined && sessionEndedAfter(state, sessionID, asOf))
  ) return state;
  const next = { ...state, options: set(state.options, sessionID, options) };
  return stamp(state, next, asOf, { keys: [key], sessionID });
}

function applyQuotaList(
  state: AdapterProjection,
  startToken: string,
  { windows, asOf }: QuotaPull,
): AdapterProjection {
  if (
    startToken !== state.startToken || changedAfter(state, quotaKey, asOf)
  ) return state;
  return stamp(state, { ...state, quota: windows }, asOf, { keys: [quotaKey] });
}

/** Folds one start's events, and the pulls made during it, into its state. */
export interface AdapterReducer {
  readonly initial: AdapterProjection;
  reduce(state: AdapterProjection, envelope: EventEnvelope): AdapterProjection;
  /**
   * Each `apply` takes the start token and the arguments its pull was made
   * with. A pull of another start changes nothing.
   */
  applySessionsList: typeof applySessionsList;
  applySessionGet: typeof applySessionGet;
  applyRequestInventory: typeof applyRequestInventory;
  applyTaskInventory: typeof applyTaskInventory;
  applyOptionsList: typeof applyOptionsList;
  applyQuotaList: typeof applyQuotaList;
}

export function createAdapterReducer(startToken: string): AdapterReducer {
  return {
    initial: {
      startToken,
      seq: 0,
      quota: [],
      sessionRuntimes: new Map(),
      retiredRuntimes: new Set(),
      retiredSessionRuntimes: new Map(),
      sessions: new Map(),
      transcripts: new Map(),
      requests: new Map(),
      resolvedRequests: new Map(),
      tasks: new Map(),
      turns: new Map(),
      endedTurns: new Map(),
      options: new Map(),
      capabilities: new Map(),
      watermarks: { entities: new Map(), sessions: new Map() },
    },
    reduce,
    applySessionsList,
    applySessionGet,
    applyRequestInventory,
    applyTaskInventory,
    applyOptionsList,
    applyQuotaList,
  };
}
