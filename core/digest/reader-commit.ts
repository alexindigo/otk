// SPDX-License-Identifier: LGPL-3.0-only
import type { DigestDb } from "@otk/store";

/** Coordinates checkpoints in providerDb with projections in digest.db.
 * Records a pending token inside providerDb and a committed token inside db so
 * an interrupted or rolled-back projection commit invalidates provider state. */
export class ReaderCommitCoordinator {
  #activeWrites?: Set<string>;
  #depth = 0;

  constructor(
    readonly db: DigestDb,
    readonly providerDb: DigestDb,
    readonly reader: string,
  ) {
    providerDb.connection.exec(`
      CREATE TABLE IF NOT EXISTS otk_reader_pending_commit (
        token TEXT NOT NULL,
        session_id TEXT NOT NULL,
        PRIMARY KEY (token, session_id)
      )
    `);
    db.connection.exec(`
      CREATE TABLE IF NOT EXISTS otk_reader_committed (
        reader TEXT NOT NULL,
        token TEXT NOT NULL,
        PRIMARY KEY (reader, token)
      )
    `);
  }

  recordWrite(sessionID: string): void {
    this.#activeWrites?.add(sessionID);
  }

  transact<T>(callback: () => T, onRollback: (sessionID: string) => void): T {
    if (this.#depth > 0) return callback();
    const written = new Set<string>();
    const token = crypto.randomUUID();
    let providerCommitted = false;
    this.#depth = 1;
    this.#activeWrites = written;
    try {
      const value = this.db.transaction(() => {
        const result = this.providerDb.transaction(() => {
          const inner = callback();
          if (written.size > 0) {
            const mark = this.providerDb.connection.prepare(
              "INSERT OR REPLACE INTO otk_reader_pending_commit(token, session_id) VALUES(?, ?)",
            );
            for (const sessionID of written) mark.run(token, sessionID);
          }
          return inner;
        });
        providerCommitted = true;
        if (written.size > 0) {
          this.db.connection.prepare(
            "INSERT INTO otk_reader_committed(reader, token) VALUES(?, ?)",
          ).run(this.reader, token);
        }
        return result;
      });
      if (written.size > 0) this.#clearMarkers(token);
      return value;
    } catch (error) {
      if (providerCommitted && written.size > 0) {
        this.#recoverToken(token, [...written], onRollback);
      }
      throw error;
    } finally {
      this.#depth = 0;
      this.#activeWrites = undefined;
    }
  }

  reconcile(invalidate: (sessionID: string) => void): string[] {
    const rows = this.providerDb.connection.prepare(
      "SELECT token, session_id FROM otk_reader_pending_commit ORDER BY token, session_id",
    ).all();
    if (!rows.length) return [];
    const byToken = new Map<string, string[]>();
    for (const row of rows) {
      const token = String(row.token);
      const list = byToken.get(token) ?? [];
      list.push(String(row.session_id));
      byToken.set(token, list);
    }
    const recovered: string[] = [];
    for (const [token, sessionIDs] of byToken) {
      const committed = this.db.connection.prepare(
        "SELECT 1 FROM otk_reader_committed WHERE reader=? AND token=?",
      ).get(this.reader, token);
      if (committed) {
        this.#clearMarkers(token);
        continue;
      }
      this.#recoverToken(token, sessionIDs, invalidate);
      recovered.push(...sessionIDs);
    }
    return recovered;
  }

  #recoverToken(
    token: string,
    sessionIDs: readonly string[],
    invalidate: (sessionID: string) => void,
  ): void {
    this.providerDb.transaction(() => {
      for (const sessionID of sessionIDs) invalidate(sessionID);
      this.providerDb.connection.prepare(
        "DELETE FROM otk_reader_pending_commit WHERE token=?",
      ).run(token);
    });
  }

  #clearMarkers(token: string): void {
    this.providerDb.transaction(() => {
      this.providerDb.connection.prepare(
        "DELETE FROM otk_reader_pending_commit WHERE token=?",
      ).run(token);
    });
    this.db.transaction(() => {
      this.db.connection.prepare(
        "DELETE FROM otk_reader_committed WHERE reader=? AND token=?",
      ).run(this.reader, token);
    });
  }
}
