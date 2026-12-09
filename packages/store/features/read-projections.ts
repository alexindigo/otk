// SPDX-License-Identifier: LGPL-3.0-only
import type { DatabaseSync } from "node:sqlite";
import type { StoreQueries } from "../wal-reader.ts";

/** Internal adapter for fixed projections that also read inside a write scope. */
export function connectionReadQueries(
  connection: Pick<DatabaseSync, "prepare">,
): StoreQueries {
  return {
    get: (sql, ...params) => connection.prepare(sql).get(...params),
    all: (sql, ...params) => connection.prepare(sql).all(...params),
  };
}
