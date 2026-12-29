// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key } from "./metadata.ts";
import {
  SessionDirectory,
  type SessionDirectoryKey,
} from "./session-directory.ts";

export const heldTranscriptsMigrations: FeatureMigrations = {
  feature: "held-transcripts",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/held-transcripts/001.sql", import.meta.url),
  }, {
    version: 2,
    sql: new URL("./migrations/held-transcripts/002.sql", import.meta.url),
  }, {
    version: 3,
    sql: new URL("./migrations/held-transcripts/003.sql", import.meta.url),
  }, {
    version: 4,
    sql: new URL("./migrations/held-transcripts/004.sql", import.meta.url),
  }, {
    version: 5,
    sql: new URL("./migrations/held-transcripts/005.sql", import.meta.url),
  }],
};

export const MAX_HELD_SESSIONS = 128;

export interface LegacyHeldDrainState {
  legacyDrained: boolean;
}

/** Whether evictExcessHeldSessions should scan for pre-v5 untracked rows.
 * Once a bounded scan finds fewer than `legacyDrainLimit` orphan sessions
 * (including zero), legacy drain is complete for the store lifetime so hot
 * upserts never full-scan `held_transcript_messages`. */
export function shouldDrainLegacyHeldRows(
  count: number,
  maxSessions: number,
  legacyDrainLimit: number,
  drained: boolean,
): boolean {
  return !drained && count >= maxSessions && legacyDrainLimit > 0;
}

/** Evict oldest held transcript sessions beyond maxSessions in one bounded pass. */
export function evictExcessHeldSessions(
  table: OtkDb["connection"],
  maxSessions: number,
  legacyDrainLimit = 16,
  state?: LegacyHeldDrainState,
): number {
  const row = table.prepare(
    "SELECT COUNT(*) AS count FROM held_transcript_sessions",
  ).get() as { count?: number } | undefined;
  const count = Number(row?.count ?? 0);
  let evicted = 0;
  if (count > maxSessions) {
    const excess = count - maxSessions;
    const victims = table.prepare(
      `SELECT instance_id, session_id FROM held_transcript_sessions
       ORDER BY touched_at ASC, instance_id ASC, session_id ASC
       LIMIT ?`,
    ).all(excess) as { instance_id: string; session_id: string }[];
    const dropMessages = table.prepare(
      `DELETE FROM held_transcript_messages
       WHERE instance_id = ? AND session_id = ?`,
    );
    const dropSession = table.prepare(
      `DELETE FROM held_transcript_sessions
       WHERE instance_id = ? AND session_id = ?`,
    );
    for (const victim of victims) {
      dropMessages.run(victim.instance_id, victim.session_id);
      dropSession.run(victim.instance_id, victim.session_id);
      evicted++;
    }
  }
  // Incrementally drain legacy untracked sessions from pre-v5 databases without
  // scanning or stalling startup, and stop scanning once drained.
  if (
    shouldDrainLegacyHeldRows(
      count,
      maxSessions,
      legacyDrainLimit,
      state?.legacyDrained ?? false,
    )
  ) {
    const legacy = table.prepare(
      `SELECT DISTINCT m.instance_id, m.session_id
       FROM held_transcript_messages m
       LEFT JOIN held_transcript_sessions s
         ON s.instance_id = m.instance_id AND s.session_id = m.session_id
       WHERE s.session_id IS NULL
       LIMIT ?`,
    ).all(legacyDrainLimit) as { instance_id: string; session_id: string }[];
    if (legacy.length) {
      const dropMessages = table.prepare(
        `DELETE FROM held_transcript_messages
         WHERE instance_id = ? AND session_id = ?`,
      );
      for (const victim of legacy) {
        dropMessages.run(victim.instance_id, victim.session_id);
        evicted++;
      }
    }
    if (state && legacy.length < legacyDrainLimit) {
      state.legacyDrained = true;
    }
  }
  return evicted;
}

/** Trim excess oldest held rows for one session without rewriting the retained
 * tail. When `selectEvictions` is omitted, evicts the oldest `count - maxMessages`
 * rows; when provided, only runs if `count > maxMessages` so callers can retain
 * full active-turn families identically to `replace()`. */
export function trimHeldWindow(
  table: OtkDb["connection"],
  { instanceID, sessionID }: HeldTranscriptKey,
  maxMessages: number,
  selectEvictions?: (
    rows: readonly HeldTranscriptBody[],
    limit: number,
  ) => readonly string[],
): number {
  if (!Number.isSafeInteger(maxMessages) || maxMessages < 1) {
    throw new TypeError("Invalid held transcript window size");
  }
  const row = table.prepare(
    `SELECT COUNT(*) AS count FROM held_transcript_messages
     WHERE instance_id = ? AND session_id = ?`,
  ).get(instanceID, sessionID) as { count?: number } | undefined;
  const count = Number(row?.count ?? 0);
  if (count <= maxMessages) return 0;
  const excess = count - maxMessages;
  const ids: readonly string[] = selectEvictions
    ? selectEvictions(
      table.prepare(
        `SELECT message_id AS id, body FROM held_transcript_messages
         WHERE instance_id = ? AND session_id = ?
         ORDER BY ordinal ASC, message_id ASC`,
      ).all(instanceID, sessionID) as unknown as HeldTranscriptBody[],
      maxMessages,
    )
    : (table.prepare(
      `SELECT message_id AS id FROM held_transcript_messages
       WHERE instance_id = ? AND session_id = ?
       ORDER BY ordinal ASC, message_id ASC
       LIMIT ?`,
    ).all(instanceID, sessionID, excess) as { id: string }[]).map(({ id }) =>
      id
    );
  if (!ids.length) return 0;
  const drop = table.prepare(
    `DELETE FROM held_transcript_messages
     WHERE instance_id = ? AND session_id = ? AND message_id = ?`,
  );
  let trimmed = 0;
  for (const id of ids) {
    const res = drop.run(instanceID, sessionID, id);
    trimmed += Number(res.changes);
  }
  return trimmed;
}

export type HeldTranscriptKey = SessionDirectoryKey;

export interface HeldTranscriptBody {
  id: string;
  body: string;
}

export interface HeldTranscriptEntry extends HeldTranscriptBody {
  inProgress: boolean;
}

export interface HeldTranscriptRow extends HeldTranscriptBody {
  ordinal: number;
  generation: number;
}

/** Persistence owns window bounds and order; callers supply encoded bodies in source order. */
export class HeldTranscripts {
  #lastTouch = 0;
  readonly #evictionState: LegacyHeldDrainState = { legacyDrained: false };
  constructor(
    readonly db: OtkDb,
    readonly directory: SessionDirectory = new SessionDirectory(db),
    readonly maxSessions = MAX_HELD_SESSIONS,
  ) {
    if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) {
      throw new TypeError("Invalid held transcript session cap");
    }
  }

  #touchClock(): number {
    const now = Date.now();
    this.#lastTouch = now > this.#lastTouch ? now : this.#lastTouch + 1;
    return this.#lastTouch;
  }

  generation(key: HeldTranscriptKey): number | undefined {
    return this.directory.generation(key);
  }

  current(key: HeldTranscriptKey, generation: number): boolean {
    return this.directory.current(key, generation);
  }

  purge({ instanceID, sessionID }: HeldTranscriptKey): void {
    this.db.write((tx) => {
      this.directory.accept({ instanceID, sessionID }, true, tx);
      this.db.connection.prepare(
        `DELETE FROM held_transcript_messages
         WHERE instance_id = ? AND session_id = ?`,
      ).run(instanceID, sessionID);
      this.db.connection.prepare(
        `DELETE FROM held_transcript_sessions
         WHERE instance_id = ? AND session_id = ?`,
      ).run(instanceID, sessionID);
    });
  }

  /** Drop rebuildable cached transcript bodies for sessions leaving an instance
   * without marking them deleted in the directory. */
  deleteSessions(
    sessionIDs: readonly string[],
    instanceID: string,
    tx?: StoreWrite,
  ): number {
    const instance = key(instanceID);
    const ids = [...new Set(sessionIDs.map(key))];
    if (!ids.length) return 0;
    return this.db.write(() => {
      const encoded = JSON.stringify(ids);
      const result = this.db.connection.prepare(
        `DELETE FROM held_transcript_messages
         WHERE instance_id = ?
           AND session_id IN (SELECT value FROM json_each(?))`,
      ).run(instance, encoded);
      this.db.connection.prepare(
        `DELETE FROM held_transcript_sessions
         WHERE instance_id = ?
           AND session_id IN (SELECT value FROM json_each(?))`,
      ).run(instance, encoded);
      return Number(result.changes);
    }, tx);
  }

  read({ instanceID, sessionID }: HeldTranscriptKey): HeldTranscriptBody[] {
    return this.db.connection.prepare(
      `SELECT message_id AS id, body FROM held_transcript_messages
       WHERE instance_id = ? AND session_id = ? ORDER BY ordinal`,
    ).all(instanceID, sessionID) as unknown as HeldTranscriptBody[];
  }

  /** Indexed single-row lookup for incremental message updates. */
  readOne(
    { instanceID, sessionID }: HeldTranscriptKey,
    id: string,
  ): HeldTranscriptRow | undefined {
    const row = this.db.connection.prepare(
      `SELECT message_id AS id, body, ordinal, generation
       FROM held_transcript_messages
       WHERE instance_id = ? AND session_id = ? AND message_id = ?`,
    ).get(instanceID, sessionID, id) as
      | { id?: string; body?: string; ordinal?: number; generation?: number }
      | undefined;
    if (typeof row?.id !== "string" || typeof row.body !== "string") {
      return undefined;
    }
    return {
      id: row.id,
      body: row.body,
      ordinal: Number(row.ordinal ?? 0),
      generation: Number(row.generation ?? 0),
    };
  }

  /** Read only the newest held row for order-preserving incremental appends. */
  tail({ instanceID, sessionID }: HeldTranscriptKey):
    | HeldTranscriptRow
    | undefined {
    const row = this.db.connection.prepare(
      `SELECT message_id AS id, body, ordinal, generation
       FROM held_transcript_messages
       WHERE instance_id = ? AND session_id = ?
       ORDER BY ordinal DESC, message_id DESC
       LIMIT 1`,
    ).get(instanceID, sessionID) as
      | { id?: string; body?: string; ordinal?: number; generation?: number }
      | undefined;
    if (typeof row?.id !== "string" || typeof row.body !== "string") {
      return undefined;
    }
    return {
      id: row.id,
      body: row.body,
      ordinal: Number(row.ordinal ?? 0),
      generation: Number(row.generation ?? 0),
    };
  }

  /** Upsert a single message row and trim excess oldest rows without reading
   * or rewriting the rest of the session window. */
  upsertMessage(
    key: HeldTranscriptKey,
    entry: { id: string; body: string; ordinal: number },
    limit: number,
    generation = 0,
    selectEvictions?: (
      rows: readonly HeldTranscriptBody[],
      maxMessages: number,
    ) => readonly string[],
  ): void {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError("Invalid held transcript window size");
    }
    const { instanceID, sessionID } = key;
    this.db.write(() => {
      if (!this.current(key, generation)) return;
      const table = this.db.connection;
      table.prepare(
        `INSERT INTO held_transcript_messages
           (instance_id, session_id, message_id, ordinal, generation, body)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance_id, session_id, message_id) DO UPDATE SET
           ordinal = excluded.ordinal,
           generation = excluded.generation,
           body = excluded.body
         WHERE ordinal <> excluded.ordinal
            OR generation <> excluded.generation
            OR body <> excluded.body`,
      ).run(
        instanceID,
        sessionID,
        entry.id,
        entry.ordinal,
        generation,
        entry.body,
      );
      trimHeldWindow(table, key, limit, selectEvictions);
      table.prepare(
        `INSERT INTO held_transcript_sessions (instance_id, session_id, touched_at)
         VALUES (?, ?, ?)
         ON CONFLICT(instance_id, session_id) DO UPDATE SET touched_at = excluded.touched_at`,
      ).run(instanceID, sessionID, this.#touchClock());
      evictExcessHeldSessions(
        table,
        this.maxSessions,
        undefined,
        this.#evictionState,
      );
    });
  }

  /** Remove one held message row without rewriting remaining rows. */
  removeMessage(
    key: HeldTranscriptKey,
    id: string,
    generation = 0,
  ): void {
    const { instanceID, sessionID } = key;
    this.db.write(() => {
      if (!this.current(key, generation)) return;
      const table = this.db.connection;
      table.prepare(
        `DELETE FROM held_transcript_messages
         WHERE instance_id = ? AND session_id = ? AND message_id = ?`,
      ).run(instanceID, sessionID, id);
      const remaining = table.prepare(
        `SELECT 1 FROM held_transcript_messages
         WHERE instance_id = ? AND session_id = ?
         LIMIT 1`,
      ).get(instanceID, sessionID);
      if (!remaining) {
        table.prepare(
          `DELETE FROM held_transcript_sessions
           WHERE instance_id = ? AND session_id = ?`,
        ).run(instanceID, sessionID);
      }
    });
  }

  /** A part mutation cannot change window membership or ordering. */
  update(
    key: HeldTranscriptKey,
    id: string,
    change: (body: string) => string,
  ): void {
    const { instanceID, sessionID } = key;
    const table = this.db.connection;
    const row = table.prepare(
      `SELECT body, generation FROM held_transcript_messages
       WHERE instance_id = ? AND session_id = ? AND message_id = ?`,
    ).get(instanceID, sessionID, id);
    if (typeof row?.body !== "string") return;
    const next = change(row.body);
    if (row.body === next) return;
    this.db.write(() => {
      if (!this.current(key, Number(row.generation))) return;
      table.prepare(
        `UPDATE held_transcript_messages SET body = ?
         WHERE instance_id = ? AND session_id = ? AND message_id = ?`,
      ).run(next, instanceID, sessionID, id);
    });
  }

  replace(
    { instanceID, sessionID }: HeldTranscriptKey,
    entries: readonly HeldTranscriptEntry[],
    limit: number,
    generation = 0,
  ): void {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError("Invalid held transcript window size");
    }
    const first = Math.max(0, entries.length - limit);
    const kept = entries.filter((entry, index) =>
      index >= first || entry.inProgress
    );
    this.db.write(() => {
      if (!this.current({ instanceID, sessionID }, generation)) return;
      const table = this.db.connection;
      table.prepare(
        `DELETE FROM held_transcript_messages
         WHERE instance_id = ? AND session_id = ?
           AND message_id NOT IN (SELECT value FROM json_each(?))`,
      ).run(instanceID, sessionID, JSON.stringify(kept.map(({ id }) => id)));
      const insert = table.prepare(
        `INSERT INTO held_transcript_messages
           (instance_id, session_id, message_id, ordinal, generation, body)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance_id, session_id, message_id) DO UPDATE SET
           ordinal = excluded.ordinal, body = excluded.body
         WHERE ordinal <> excluded.ordinal OR body <> excluded.body`,
      );
      for (const [order, entry] of kept.entries()) {
        insert.run(
          instanceID,
          sessionID,
          entry.id,
          order,
          generation,
          entry.body,
        );
      }
      if (kept.length) {
        table.prepare(
          `INSERT INTO held_transcript_sessions (instance_id, session_id, touched_at)
           VALUES (?, ?, ?)
           ON CONFLICT(instance_id, session_id) DO UPDATE SET touched_at = excluded.touched_at`,
        ).run(instanceID, sessionID, this.#touchClock());
        evictExcessHeldSessions(
          table,
          this.maxSessions,
          undefined,
          this.#evictionState,
        );
      } else {
        table.prepare(
          `DELETE FROM held_transcript_sessions
           WHERE instance_id = ? AND session_id = ?`,
        ).run(instanceID, sessionID);
      }
    });
  }
}
