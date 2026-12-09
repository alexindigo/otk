// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb, type StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { connectionReadQueries } from "./read-projections.ts";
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
  }],
};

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
  readonly #writer?: OtkDb;
  readonly #queries: StoreQueries;
  constructor(
    source: OtkDb | StoreQueries,
    readonly directory: SessionDirectory = new SessionDirectory(source),
  ) {
    this.#writer = source instanceof OtkDb ? source : undefined;
    this.#queries = source instanceof OtkDb
      ? connectionReadQueries(source.connection)
      : source;
  }

  get db(): OtkDb {
    if (!this.#writer) {
      throw new Error("Use the durable worker to retain transcripts");
    }
    return this.#writer;
  }

  generation(key: HeldTranscriptKey): number | undefined {
    return this.directory.generation(key);
  }

  current(key: HeldTranscriptKey, generation: number): boolean {
    return this.directory.current(key, generation);
  }

  purge({ instanceID, sessionID }: HeldTranscriptKey, tx?: StoreWrite): void {
    this.db.write((scope) => {
      this.directory.accept({ instanceID, sessionID }, true, scope);
      this.db.connection.prepare(
        `DELETE FROM held_transcript_messages
         WHERE instance_id = ? AND session_id = ?`,
      ).run(instanceID, sessionID);
    }, tx);
  }

  read({ instanceID, sessionID }: HeldTranscriptKey): HeldTranscriptBody[] {
    return this.#queries.all(
      `SELECT message_id AS id, body FROM held_transcript_messages
       WHERE instance_id = ? AND session_id = ? ORDER BY ordinal`,
      instanceID,
      sessionID,
    ).map(({ id, body }) => ({ id: String(id), body: String(body) }));
  }

  /** A part mutation cannot change window membership or ordering. */
  update(
    key: HeldTranscriptKey,
    id: string,
    change: (body: string) => string,
    tx?: StoreWrite,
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
    }, tx);
  }

  replace(
    { instanceID, sessionID }: HeldTranscriptKey,
    entries: readonly HeldTranscriptEntry[],
    limit: number,
    generation = 0,
    tx?: StoreWrite,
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
    }, tx);
  }
}
