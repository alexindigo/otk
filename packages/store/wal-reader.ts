// SPDX-License-Identifier: LGPL-3.0-only
import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
} from "node:sqlite";
import { join } from "@std/path";
import { cachedStatements } from "./sqlite.ts";

type Row = Record<string, SQLOutputValue>;

/** Trusted read composition supplies fixed SQL and binds values; no handles escape. */
export interface StoreQueries {
  get(sql: string, ...params: SQLInputValue[]): Row | undefined;
  all(sql: string, ...params: SQLInputValue[]): Row[];
}

export class WalReader {
  readonly #db: DatabaseSync;
  readonly queries: StoreQueries;

  constructor(statePath: string, busyms: number) {
    const db = this.#db = cachedStatements(
      new DatabaseSync(join(statePath, "otk.db"), {
        readOnly: true,
      }),
    );
    try {
      db.exec(
        `PRAGMA busy_timeout=${busyms}; PRAGMA mmap_size=0; PRAGMA query_only=ON`,
      );
    } catch (error) {
      db.close();
      throw error;
    }
    this.queries = Object.freeze(
      {
        get: (sql: string, ...params: SQLInputValue[]) =>
          this.#statement(sql).get(...params),
        all: (sql: string, ...params: SQLInputValue[]) =>
          this.#statement(sql).all(...params),
      } satisfies StoreQueries,
    );
  }

  #statement(sql: string) {
    // Do not expose transaction control, ATTACH, or writable connection PRAGMAs.
    if (!/^\s*(SELECT|WITH)\b/i.test(sql)) {
      throw new TypeError("Expected a store read query");
    }
    return this.#db.prepare(sql);
  }

  /** BEGIN alone is deferred. Touch a real migrated table before posting a write. */
  pinAcknowledgedSnapshot(): void {
    this.#db.exec("BEGIN");
    try {
      this.#db.prepare("SELECT version FROM otk_migrations LIMIT 1").get();
    } catch (error) {
      this.releaseSnapshot();
      throw error;
    }
  }

  /** End the read-only transaction; the next synchronous read gets fresh WAL state. */
  releaseSnapshot(): void {
    this.#db.exec("ROLLBACK");
  }

  close(): void {
    this.#db.close();
  }
}
