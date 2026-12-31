// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ContentSession,
  IndexMetadata,
  ServerFrame,
  SessionStructure,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";

/** What names and places a session. A few hundred bytes, so it is kept for
 * every session ever seen, long after its messages have left the browser. */
export interface SessionRecord {
  id: string;
  title: string;
  directory: string;
  owner?: string;
  parentID?: string;
  projectID?: string;
  archived?: boolean;
  /** Its server reported it deleted. The record stays, so a page load knows
   * not to read it. */
  deleted?: boolean;
  time?: { created: number; updated?: number };
}

/** Keep only the record's own fields; read results can carry much more. */
export function sessionRecord(session: ContentSession): SessionRecord {
  const { id, title, directory, owner, parentID, projectID, archived, time } =
    session;
  return {
    id,
    title,
    directory,
    owner,
    parentID,
    projectID,
    archived,
    // Only an existing session can be read.
    deleted: false,
    time,
  };
}
export function indexedSession(entry: IndexMetadata): SessionRecord {
  const { id, title, directory, owner, parentID, projectID, archived } = entry;
  return {
    id,
    title,
    directory,
    owner,
    parentID,
    projectID,
    archived,
    deleted: !!entry.deleted,
    time: { created: entry.timeCreated, updated: entry.timeUpdated },
  };
}
export function listedSession(row: SessionStructure): SessionRecord {
  const { id, title, directory, parentID, timeCreated, archived } = row;
  return {
    id,
    title,
    directory,
    parentID,
    ...(archived !== undefined ? { archived } : {}),
    time: { created: timeCreated },
  };
}

export function isSessionRecord(value: unknown): value is SessionRecord {
  if (!value || typeof value !== "object") return false;
  const { id, title, directory } = value as Partial<SessionRecord>;
  return typeof id === "string" && typeof title === "string" &&
    typeof directory === "string";
}

/** The session record a message page or metadata read carries, if any. */
export function deliveredSession(
  frame: ServerFrame,
): SessionRecord | undefined {
  let session: unknown;
  if (frame.t === "load.chunk") {
    session = frame.data.kind === "message-page"
      ? frame.data.page?.session
      : frame.data.kind === "session-metadata"
      ? frame.data.session
      : undefined;
  } else if (frame.t === "request.result" && frame.outcome.ok) {
    const page = frame.outcome.result as
      | { sessionID?: unknown; session?: { id?: unknown } }
      | null
      | undefined;
    // Only a message page names its session twice.
    session = page?.sessionID !== undefined &&
        page.sessionID === page.session?.id
      ? page.session
      : undefined;
  }
  return isSessionRecord(session)
    ? sessionRecord(session as ContentSession)
    : undefined;
}

/** Add what a source knows without dropping what it does not mention. */
export function mergeSessionRecord(
  known: SessionRecord | undefined,
  next: SessionRecord,
): SessionRecord {
  const merged: SessionRecord = { ...known, ...next };
  if (!known) return merged;
  merged.owner = next.owner ?? known.owner;
  merged.parentID = next.parentID ?? known.parentID;
  merged.projectID = next.projectID ?? known.projectID;
  merged.archived = next.archived ?? known.archived;
  merged.deleted = next.deleted ?? known.deleted;
  merged.time = next.time && { ...known.time, ...next.time };
  return merged;
}

/** Activity alone moves `time.updated`; it is no reason to store again. */
export function sameSessionRecord(a: SessionRecord, b: SessionRecord): boolean {
  return a.id === b.id && a.title === b.title && a.directory === b.directory &&
    a.owner === b.owner && a.parentID === b.parentID &&
    a.projectID === b.projectID && !!a.archived === !!b.archived &&
    !!a.deleted === !!b.deleted;
}

/** Where a record came from, weakest first. The copy inside a saved transcript
 * is as old as that transcript; the saved record follows every later change. */
const AUTHORITY = { transcript: 0, saved: 1, live: 2 };
export type SessionSource = keyof typeof AUTHORITY;

/** Session records per server. The index stays the first authority; this
 * answers for every session it does not hold. */
export function createSessionFacts(factory: StateFactory = createState) {
  const servers = new Map<
    string,
    Map<string, { record: SessionRecord; source: SessionSource }>
  >();
  const clock = factory({ revision: 0 });
  const publish = () =>
    clock.update((draft) => {
      draft.revision++;
    });
  return {
    get(server: string, sessionID: string): SessionRecord | undefined {
      void clock.state.revision;
      return servers.get(server)?.get(sessionID)?.record;
    },
    /** Returns the records that changed. A weaker source never replaces what
     * a stronger one has said. */
    learn(
      server: string,
      records: Iterable<SessionRecord>,
      source: SessionSource,
    ): SessionRecord[] {
      let table = servers.get(server);
      if (!table) servers.set(server, table = new Map());
      const changed: SessionRecord[] = [];
      for (const record of records) {
        const known = table.get(record.id);
        if (known && AUTHORITY[source] < AUTHORITY[known.source]) continue;
        const next = mergeSessionRecord(known?.record, record);
        table.set(next.id, { record: next, source });
        if (!known || !sameSessionRecord(known.record, next)) {
          changed.push(next);
        }
      }
      if (changed.length) publish();
      return changed;
    },
    forget(server: string, sessionID: string): void {
      if (servers.get(server)?.delete(sessionID)) publish();
    },
    clear(server: string): void {
      if (servers.delete(server)) publish();
    },
  };
}
