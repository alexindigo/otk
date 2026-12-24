// SPDX-License-Identifier: LGPL-3.0-only
// Internal reducer helpers for `asOf` pull watermarks; not re-exported.
import type { AdapterEvent } from "./events.ts";
import type { RequestID, SessionID, TaskID } from "./ids.ts";
import type { AdapterProjection } from "./reducer.ts";

export const sessionKey = (id: SessionID): string => `session:${id}`;
export const requestKey = (id: RequestID): string => `request:${id}`;
export const taskKey = (id: TaskID): string => `task:${id}`;
export const optionsKey = (id: SessionID | undefined): string =>
  `options:${id ?? ""}`;
export const quotaKey = "quota";

/** The entity an event reports on, even one this projection never saw. */
export function eventKey(event: AdapterEvent): string | undefined {
  if (event.type === "task.upsert") return taskKey(event.task.id);
  switch (event.type) {
    case "session.upsert":
      return sessionKey(event.session.id);
    case "session.remove":
      return sessionKey(event.sessionID);
    case "request.upsert":
      return requestKey(event.request.id);
    case "request.resolved":
      return requestKey(event.requestID);
    case "task.ended":
      return taskKey(event.taskID);
    case "options.updated":
      return optionsKey(event.sessionID);
    case "quota.updated":
      return quotaKey;
  }
}

/** The session an event names, if any. */
export function eventSession(event: AdapterEvent): SessionID | undefined {
  if (event.type === "task.upsert") return event.task.sessionID;
  switch (event.type) {
    case "runtime.restarted":
      return event.scope === "instance" ? undefined : event.scope.sessionID;
    case "session.upsert":
      return event.session.id;
    case "request.upsert":
      return event.request.sessionID;
    default:
      return "sessionID" in event ? event.sessionID : undefined;
  }
}

/** Whether an entity changed after a pull with this `asOf` began. */
export function changedAfter(
  { watermarks }: Pick<AdapterProjection, "watermarks">,
  key: string,
  asOf: number,
): boolean {
  return (watermarks.entities.get(key) ?? 0) > asOf;
}

function changedIDs<Key, Value>(
  before: ReadonlyMap<Key, Value>,
  after: ReadonlyMap<Key, Value>,
): readonly Key[] {
  if (before === after) return [];
  return [...new Set([...before.keys(), ...after.keys()])].filter((id) =>
    before.get(id) !== after.get(id)
  );
}

function raise<Key>(
  marks: ReadonlyMap<Key, number>,
  keys: ReadonlySet<Key>,
  seq: number,
): ReadonlyMap<Key, number> {
  const behind = [...keys].filter((key) => (marks.get(key) ?? 0) < seq);
  if (!behind.length) return marks;
  const next = new Map(marks);
  for (const key of behind) next.set(key, seq);
  return next;
}

/**
 * Marks as known at `seq` what `named` lists and every session, request and
 * task that differs between the two states, so that what an event settles or
 * removes along with its own entity is marked too.
 */
export function stamp(
  before: AdapterProjection,
  after: AdapterProjection,
  seq: number,
  named: {
    readonly keys?: readonly (string | undefined)[];
    readonly sessionID?: SessionID;
  },
): AdapterProjection {
  const entities = new Set(
    named.keys?.filter((key): key is string => key !== undefined),
  );
  const sessions = new Set<SessionID>();
  if (named.sessionID !== undefined) sessions.add(named.sessionID);
  for (const id of changedIDs(before.sessions, after.sessions)) {
    entities.add(sessionKey(id));
    sessions.add(id);
  }
  function compare<ID, Value>(
    old: ReadonlyMap<SessionID, ReadonlyMap<ID, Value>>,
    current: ReadonlyMap<SessionID, ReadonlyMap<ID, Value>>,
    key: (id: ID) => string,
  ) {
    for (const sessionID of changedIDs(old, current)) {
      const rows = changedIDs(
        old.get(sessionID) ?? new Map(),
        current.get(sessionID) ?? new Map(),
      );
      for (const id of rows) entities.add(key(id));
      if (rows.length) sessions.add(sessionID);
    }
  }
  compare(before.requests, after.requests, requestKey);
  compare(before.resolvedRequests, after.resolvedRequests, requestKey);
  compare(before.tasks, after.tasks, taskKey);
  return {
    ...after,
    watermarks: {
      entities: raise(after.watermarks.entities, entities, seq),
      sessions: raise(after.watermarks.sessions, sessions, seq),
    },
  };
}
