// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";

export const heldTranscriptsMigrations: FeatureMigrations = {
  feature: "held-transcripts",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/held-transcripts/001.sql", import.meta.url),
  }],
};

export interface HeldTranscriptKey {
  instanceID: string;
  sessionID: string;
}

export interface HeldTranscriptBody {
  id: string;
  body: string;
}

export interface HeldTranscriptEntry extends HeldTranscriptBody {
  inProgress: boolean;
}

/** Persistence owns window bounds and order; callers supply encoded bodies in source order. */
export class HeldTranscripts {
  constructor(readonly db: OtkDb) {}

  generation({ instanceID, sessionID }: HeldTranscriptKey): number | undefined {
    const fence = this.db.connection.prepare(
      `SELECT generation, deleted FROM held_transcript_tombstones
       WHERE instance_id = ? AND session_id = ?`,
    ).get(instanceID, sessionID);
    return fence?.deleted ? undefined : Number(fence?.generation ?? 0);
  }

  current(key: HeldTranscriptKey, generation: number): boolean {
    return this.generation(key) === generation;
  }

  purge({ instanceID, sessionID }: HeldTranscriptKey): void {
    this.db.write(() => {
      const table = this.db.connection;
      table.prepare(
        `INSERT INTO held_transcript_tombstones
           (instance_id, session_id, generation, deleted) VALUES (?, ?, 1, 1)
         ON CONFLICT(instance_id, session_id) DO UPDATE SET
           generation = generation + 1, deleted = 1 WHERE deleted = 0`,
      ).run(instanceID, sessionID);
      table.prepare(
        `DELETE FROM held_transcript_messages
         WHERE instance_id = ? AND session_id = ?`,
      ).run(instanceID, sessionID);
    });
  }

  read({ instanceID, sessionID }: HeldTranscriptKey): HeldTranscriptBody[] {
    return this.db.connection.prepare(
      `SELECT message_id AS id, body FROM held_transcript_messages
       WHERE instance_id = ? AND session_id = ? ORDER BY ordinal`,
    ).all(instanceID, sessionID) as unknown as HeldTranscriptBody[];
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
    });
  }
}
