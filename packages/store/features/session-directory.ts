// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb, type StoreWrite } from "../db.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { connectionReadQueries } from "./read-projections.ts";

export type SessionDirectoryKey = {
  instanceID: string;
  sessionID: string;
};

/** A session's lifetime as the Directory knows it. `live` includes a session
 * never seen; whether it exists is proven by the reads that use it. */
export type DirectoryVerdict = {
  state: "live" | "deleted" | "missing";
  generation: number;
  /** A notice about this verdict was dismissed. */
  acknowledged?: true;
};

/** Durable native lifetimes. A resurrection never reuses a pre-delete token.
 * `deleted` comes only from the accepted index; `missing` only from native's
 * own verdict that the session does not exist. */
export class SessionDirectory {
  // Missing keys, loaded once: positive evidence arrives on every list row,
  // and only a missing session needs a write.
  #missing?: Set<string>;
  readonly #writer?: OtkDb;
  readonly #queries: StoreQueries;

  constructor(source: OtkDb | StoreQueries) {
    if (source instanceof OtkDb) {
      this.#writer = source;
      this.#queries = connectionReadQueries(source.connection);
    } else this.#queries = source;
  }

  get db(): OtkDb {
    if (!this.#writer) {
      throw new Error("Use the durable worker to write session verdicts");
    }
    return this.#writer;
  }

  #missingSet(): Set<string> {
    return this.#missing ??= new Set(
      this.missingKeys().map((key) => directoryKey(key)),
    );
  }

  verdict({ instanceID, sessionID }: SessionDirectoryKey): DirectoryVerdict {
    const row = this.#queries.get(
      `SELECT generation, deleted, missing, acknowledged
       FROM session_directory_generations
       WHERE instance_id=? AND session_id=?`,
      instanceID,
      sessionID,
    );
    const generation = Number(row?.generation ?? 0);
    return {
      state: row?.deleted ? "deleted" : row?.missing ? "missing" : "live",
      generation,
      ...(row?.acknowledged != null && Number(row.acknowledged) === generation
        ? { acknowledged: true as const }
        : {}),
    };
  }

  generation(key: SessionDirectoryKey): number | undefined {
    const verdict = this.verdict(key);
    return verdict.state === "live" ? verdict.generation : undefined;
  }

  current(key: SessionDirectoryKey, generation: number): boolean {
    return this.generation(key) === generation;
  }

  /** The index's accepted lifetime change. A resurrection also ends a
   * native missing verdict. */
  accept(
    { instanceID, sessionID }: SessionDirectoryKey,
    deleted: boolean,
    tx?: StoreWrite,
  ): void {
    this.db.write((scope) => {
      const table = this.db.connection;
      if (deleted) {
        table.prepare(
          `INSERT INTO session_directory_generations
             (instance_id, session_id, generation, deleted, missing)
           VALUES (?, ?, 1, 1, 0)
           ON CONFLICT(instance_id,session_id) DO UPDATE SET
             generation=generation+1, deleted=1 WHERE deleted=0`,
        ).run(instanceID, sessionID);
      } else {
        table.prepare(
          `UPDATE session_directory_generations
           SET generation=generation+1, deleted=0, missing=0
           WHERE instance_id=? AND session_id=? AND (deleted=1 OR missing=1)`,
        ).run(instanceID, sessionID);
      }
      if (!deleted) {
        this.db.afterCommit(
          scope,
          () =>
            this.#missingSet().delete(directoryKey({ instanceID, sessionID })),
        );
      }
    }, tx);
  }

  /** Native said the session does not exist. Returns whether this ended a
   * live lifetime; a deleted session keeps its deletion. */
  missing(
    { instanceID, sessionID }: SessionDirectoryKey,
    tx?: StoreWrite,
  ): boolean {
    let changed = 0;
    this.db.write((scope) => {
      changed = Number(
        this.db.connection.prepare(
          `INSERT INTO session_directory_generations
             (instance_id, session_id, generation, deleted, missing)
           VALUES (?, ?, 1, 0, 1)
           ON CONFLICT(instance_id,session_id) DO UPDATE SET
             generation=generation+1, missing=1
           WHERE deleted=0 AND missing=0`,
        ).run(instanceID, sessionID).changes,
      );
      if (changed > 0) {
        this.db.afterCommit(
          scope,
          () => this.#missingSet().add(directoryKey({ instanceID, sessionID })),
        );
      }
    }, tx);
    return changed > 0;
  }

  /** Native showed the session again. Returns whether this reopened it. */
  found(
    { instanceID, sessionID }: SessionDirectoryKey,
    tx?: StoreWrite,
  ): boolean {
    const cached = directoryKey({ instanceID, sessionID });
    if (tx === undefined && !this.#missingSet().has(cached)) return false;
    let changed = 0;
    this.db.write((scope) => {
      changed = Number(
        this.db.connection.prepare(
          `UPDATE session_directory_generations
           SET generation=generation+1, missing=0
           WHERE instance_id=? AND session_id=? AND missing=1 AND deleted=0`,
        ).run(instanceID, sessionID).changes,
      );
      this.db.afterCommit(scope, () => this.#missingSet().delete(cached));
    }, tx);
    return changed > 0;
  }

  /** Whether native has called this session missing in any instance; a
   * memory check, so a caller can skip owner lookups for every other row. */
  isMissing(sessionID: string): boolean {
    if (!this.#writer) {
      return !!this.#queries.get(
        "SELECT 1 FROM session_directory_generations WHERE session_id=? AND missing=1 AND deleted=0 LIMIT 1",
        sessionID,
      );
    }
    for (const key of this.#missingSet()) {
      if ((JSON.parse(key) as string[])[1] === sessionID) return true;
    }
    return false;
  }

  /** Store a notice dismissal on this exact missing verdict. */
  acknowledge(
    { instanceID, sessionID }: SessionDirectoryKey,
    generation: number,
    tx?: StoreWrite,
  ): boolean {
    let changed = 0;
    this.db.write(() => {
      changed = Number(
        this.db.connection.prepare(
          `UPDATE session_directory_generations SET acknowledged=?
           WHERE instance_id=? AND session_id=? AND generation=?
             AND missing=1 AND deleted=0`,
        ).run(generation, instanceID, sessionID, generation).changes,
      );
    }, tx);
    return changed > 0;
  }

  /** Every session native has said does not exist. */
  missingKeys(): SessionDirectoryKey[] {
    return this.#queries.all(
      `SELECT instance_id, session_id FROM session_directory_generations
       WHERE missing=1 AND deleted=0`,
    ).map((row) => ({
      instanceID: String(row.instance_id),
      sessionID: String(row.session_id),
    }));
  }
}

function directoryKey({ instanceID, sessionID }: SessionDirectoryKey): string {
  return JSON.stringify([instanceID, sessionID]);
}
