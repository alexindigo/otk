// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";

export interface SessionDirectoryKey {
  instanceID: string;
  sessionID: string;
}

/** Durable native lifetimes. A resurrection never reuses a pre-delete token. */
export class SessionDirectory {
  constructor(readonly db: OtkDb) {}

  generation(
    { instanceID, sessionID }: SessionDirectoryKey,
  ): number | undefined {
    const row = this.db.connection.prepare(
      `SELECT generation, deleted FROM session_directory_generations
       WHERE instance_id=? AND session_id=?`,
    ).get(instanceID, sessionID);
    return row?.deleted ? undefined : Number(row?.generation ?? 0);
  }

  current(key: SessionDirectoryKey, generation: number): boolean {
    return this.generation(key) === generation;
  }

  accept(
    { instanceID, sessionID }: SessionDirectoryKey,
    deleted: boolean,
    tx?: StoreWrite,
  ): void {
    this.db.write(() => {
      const table = this.db.connection;
      if (deleted) {
        table.prepare(
          `INSERT INTO session_directory_generations VALUES (?, ?, 1, 1)
           ON CONFLICT(instance_id,session_id) DO UPDATE SET
             generation=generation+1, deleted=1 WHERE deleted=0`,
        ).run(instanceID, sessionID);
      } else {
        table.prepare(
          `UPDATE session_directory_generations SET generation=generation+1, deleted=0
           WHERE instance_id=? AND session_id=? AND deleted=1`,
        ).run(instanceID, sessionID);
      }
    }, tx);
  }
}
