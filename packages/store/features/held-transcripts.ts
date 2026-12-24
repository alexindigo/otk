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
  }, {
    version: 6,
    sql: new URL("./migrations/held-transcripts/006.sql", import.meta.url),
  }],
};

export const MAX_HELD_SESSIONS = 128;

/** Distinct session pairs one legacy drain step visits. */
export const HELD_LEGACY_DRAIN_SEEKS = 16;

/** Last session pair the legacy drain visited; `null` before the first seek. */
export interface HeldLegacyDrainCursor {
  instanceID: string | null;
  sessionID: string | null;
}

type HeldTable = OtkDb["connection"];

/** Durable legacy drain cursor, or `undefined` once drained (and on fresh
 * databases, which never had pre-v5 rows). */
export function readHeldLegacyDrain(
  table: HeldTable,
): HeldLegacyDrainCursor | undefined {
  const row = table.prepare(
    `SELECT instance_id, session_id FROM held_transcript_legacy_drain
     WHERE id = 1`,
  ).get();
  if (!row) return undefined;
  return {
    instanceID: row.instance_id == null ? null : String(row.instance_id),
    sessionID: row.session_id == null ? null : String(row.session_id),
  };
}

/** The message-table session pair after `cursor`: one O(log n) PK seek. */
export function nextHeldMessageSession(
  table: HeldTable,
  cursor: HeldLegacyDrainCursor,
): { instanceID: string; sessionID: string } | undefined {
  const row = cursor.instanceID === null || cursor.sessionID === null
    ? table.prepare(
      `SELECT instance_id, session_id FROM held_transcript_messages
       ORDER BY instance_id, session_id LIMIT 1`,
    ).get()
    : table.prepare(
      `SELECT instance_id, session_id FROM held_transcript_messages
       WHERE (instance_id, session_id) > (?, ?)
       ORDER BY instance_id, session_id LIMIT 1`,
    ).get(cursor.instanceID, cursor.sessionID);
  return row
    ? { instanceID: String(row.instance_id), sessionID: String(row.session_id) }
    : undefined;
}

/** One bounded step of the one-time legacy drain, inside the caller's write
 * transaction: up to `seeks` pairs after the cursor, deleting message rows of
 * pairs without a session row. Persists the cursor, or deletes the marker when
 * no pair remains. Returns the next cursor (`undefined` = drained). */
export function drainHeldLegacyStep(
  table: HeldTable,
  cursor: HeldLegacyDrainCursor,
  seeks = HELD_LEGACY_DRAIN_SEEKS,
): { cursor: HeldLegacyDrainCursor | undefined; drained: number } {
  if (!table.isTransaction) {
    throw new Error(
      "Legacy held transcript drain requires a write transaction",
    );
  }
  const tracked = table.prepare(
    `SELECT 1 FROM held_transcript_sessions
     WHERE instance_id = ? AND session_id = ?`,
  );
  const dropMessages = table.prepare(
    `DELETE FROM held_transcript_messages
     WHERE instance_id = ? AND session_id = ?`,
  );
  let next = cursor;
  let drained = 0;
  for (let seek = 0; seek < seeks; seek++) {
    const pair = nextHeldMessageSession(table, next);
    if (!pair) {
      table.prepare("DELETE FROM held_transcript_legacy_drain WHERE id = 1")
        .run();
      return { cursor: undefined, drained };
    }
    if (!tracked.get(pair.instanceID, pair.sessionID)) {
      dropMessages.run(pair.instanceID, pair.sessionID);
      drained++;
    }
    next = pair;
  }
  table.prepare(
    `UPDATE held_transcript_legacy_drain SET instance_id = ?, session_id = ?
     WHERE id = 1`,
  ).run(next.instanceID, next.sessionID);
  return { cursor: next, drained };
}

/** Evict the oldest held sessions beyond maxSessions in one bounded pass. */
export function evictOldestHeldSessions(
  table: HeldTable,
  maxSessions: number,
): number {
  const row = table.prepare(
    "SELECT COUNT(*) AS count FROM held_transcript_sessions",
  ).get() as { count?: number } | undefined;
  const count = Number(row?.count ?? 0);
  if (count <= maxSessions) return 0;
  const victims = table.prepare(
    `SELECT instance_id, session_id FROM held_transcript_sessions
     ORDER BY touched_at ASC, instance_id ASC, session_id ASC
     LIMIT ?`,
  ).all(count - maxSessions) as { instance_id: string; session_id: string }[];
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
  }
  return victims.length;
}

export type HeldTranscriptKey = SessionDirectoryKey;

export interface HeldTranscriptBody {
  id: string;
  body: string;
}

export interface HeldTranscriptEntry extends HeldTranscriptBody {
  inProgress: boolean;
}

/** Persistence owns window bounds and order; callers supply encoded bodies in source order. */
export class HeldTranscripts {
  #lastTouch = 0;
  // Committed legacy drain cursor; `undefined` once drained or never needed.
  #legacy: HeldLegacyDrainCursor | undefined;
  constructor(
    readonly db: OtkDb,
    readonly directory: SessionDirectory = new SessionDirectory(db),
    readonly maxSessions = MAX_HELD_SESSIONS,
  ) {
    if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) {
      throw new TypeError("Invalid held transcript session cap");
    }
    this.#legacy = readHeldLegacyDrain(db.connection);
  }

  /** Evict beyond the cap, then advance the legacy drain one bounded step.
   * The in-memory cursor follows the durable one only after commit. */
  #evictExcess(tx: StoreWrite): void {
    const table = this.db.connection;
    evictOldestHeldSessions(table, this.maxSessions);
    if (!this.#legacy) return;
    const { cursor } = drainHeldLegacyStep(table, this.#legacy);
    this.db.afterCommit(tx, () => {
      this.#legacy = cursor;
    });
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
    this.db.write((tx) => {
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
        this.#evictExcess(tx);
      } else {
        table.prepare(
          `DELETE FROM held_transcript_sessions
           WHERE instance_id = ? AND session_id = ?`,
        ).run(instanceID, sessionID);
      }
    });
  }
}
