// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionCapabilities } from "./capabilities.ts";
import type { AdapterEvent, EventEnvelope } from "./events.ts";
import type {
  AuthStatus,
  MessageFact,
  PartFact,
  QuotaWindow,
  RequestOffer,
  SessionOption,
  SessionSummary,
  TaskFact,
  TurnFact,
} from "./facts.ts";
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

export interface AdapterProjection {
  readonly startToken: string;
  readonly seq: number;
  readonly status?: Event<"status">;
  readonly auth?: AuthStatus;
  readonly quota: readonly QuotaWindow[];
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
  /** Requests that ended, including those that expired with their owner. */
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

function isRetired(state: AdapterProjection, envelope: EventEnvelope): boolean {
  const { event } = envelope;
  let sessionID = "sessionID" in event ? event.sessionID : undefined;
  let runtimeID: string | undefined;
  if (event.type === "runtime.restarted") {
    sessionID = event.scope === "instance" ? undefined : event.scope.sessionID;
    runtimeID = event.runtimeID;
  } else if (event.type === "session.upsert") {
    sessionID = event.session.id;
  } else if (event.type === "request.upsert") {
    sessionID = event.request.sessionID;
    if (isRuntimeOwned(event.request)) runtimeID = event.request.runtimeID;
  } else if (event.type === "task.upsert") {
    sessionID = event.task.sessionID;
    if (isRuntimeOwned(event.task)) runtimeID = event.task.runtimeID;
  }
  const retired = (id?: string) =>
    id !== undefined && (state.retiredRuntimes.has(id) ||
      (sessionID !== undefined &&
        state.retiredSessionRuntimes.get(sessionID)?.has(id)));
  return Boolean(retired(envelope.runtimeID) || retired(runtimeID));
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
  return reduceEvent(next, event) ?? next;
}

function reduceEvent(
  next: AdapterProjection,
  event: AdapterEvent,
): AdapterProjection | undefined {
  if (event.type === "session.upsert") {
    const session = event.session;
    return { ...next, sessions: set(next.sessions, session.id, session) };
  }
  if (event.type === "request.upsert") {
    const request = projectOffer(event.request);
    return {
      ...next,
      requests: updateSession(
        next.requests,
        request.sessionID,
        (requests) => set(requests, request.id, request),
      ),
      resolvedRequests: updateSession(
        next.resolvedRequests,
        request.sessionID,
        (resolved) => remove(resolved, request.id),
      ),
    };
  }
  if (event.type === "task.upsert") {
    const task = event.task;
    return {
      ...next,
      tasks: updateSession(
        next.tasks,
        task.sessionID,
        (tasks) => set(tasks, task.id, task),
      ),
    };
  }
  switch (event.type) {
    case "status":
      return { ...next, status: event };
    case "auth.updated":
      return { ...next, auth: event.status };
    case "quota.updated":
      return { ...next, quota: event.windows };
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
      return {
        ...next,
        sessions: remove(next.sessions, event.sessionID),
        transcripts: remove(next.transcripts, event.sessionID),
        requests: remove(next.requests, event.sessionID),
        resolvedRequests: remove(next.resolvedRequests, event.sessionID),
        tasks: remove(next.tasks, event.sessionID),
        turns: remove(next.turns, event.sessionID),
        endedTurns: remove(next.endedTurns, event.sessionID),
        options: remove(next.options, event.sessionID),
        capabilities: remove(next.capabilities, event.sessionID),
        sessionRuntimes: remove(next.sessionRuntimes, event.sessionID),
        retiredSessionRuntimes: remove(
          next.retiredSessionRuntimes,
          event.sessionID,
        ),
      };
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

export function createAdapterReducer(startToken: string): {
  readonly initial: AdapterProjection;
  reduce(state: AdapterProjection, envelope: EventEnvelope): AdapterProjection;
} {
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
    },
    reduce,
  };
}
