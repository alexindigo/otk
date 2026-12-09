// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb, type StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { key, MetadataChanges } from "./metadata.ts";
import { connectionReadQueries } from "./read-projections.ts";
export const finishesMigrations: FeatureMigrations = {
  feature: "finishes",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/finishes/001.sql", import.meta.url),
  }, {
    version: 2,
    sql:
      "ALTER TABLE session_finishes ADD COLUMN terminal INTEGER NOT NULL DEFAULT 0;",
  }],
};
export interface FinishChange {
  session: string;
  time: number;
  terminal?: number;
}

export function readFinishTime(
  queries: Pick<StoreQueries, "get">,
  session: string,
): number {
  return Number(
    queries.get(
      "SELECT time FROM session_finishes WHERE session=?",
      key(session),
    )
      ?.time ?? 0,
  );
}

export function readFinishTimes(
  queries: Pick<StoreQueries, "all">,
): Record<string, number> {
  return Object.fromEntries(
    queries.all("SELECT session,time FROM session_finishes")
      .map((row) => [String(row.session), Number(row.time)]),
  );
}

/** A legacy observation clock is not evidence of a provider terminal. */
export function readFinishTokens(
  queries: Pick<StoreQueries, "all">,
): Record<string, number> {
  return Object.fromEntries(
    queries.all(
      "SELECT session,terminal FROM session_finishes WHERE terminal>0",
    )
      .map((row) => [String(row.session), Number(row.terminal)]),
  );
}

export class Finishes extends MetadataChanges<FinishChange> {
  readonly #queries: StoreQueries;
  readonly #writer?: OtkDb;

  protected override changeKey(value: FinishChange): string {
    return value.session;
  }
  constructor(
    source: OtkDb | StoreQueries,
    readonly now: () => number = Date.now,
  ) {
    const db = source instanceof OtkDb ? source : undefined;
    super(db);
    this.#writer = db;
    this.#queries = source instanceof OtkDb
      ? connectionReadQueries(source.connection)
      : source;
  }
  get db(): OtkDb {
    if (!this.#writer) {
      throw new Error("Use the durable worker to write terminal tokens");
    }
    return this.#writer;
  }
  token(session: string): number {
    return Number(
      this.#queries.get(
        "SELECT terminal FROM session_finishes WHERE session=?",
        key(session),
      )?.terminal ?? 0,
    );
  }
  publishCommitted(session: string, terminal: number): void {
    if (this.#writer) {
      throw new Error("Direct finishes publish in their transaction");
    }
    this.changed({ session, time: terminal, terminal });
  }
  time(session: string): number {
    return readFinishTime(this.#queries, session);
  }
  list(): Record<string, number> {
    return readFinishTimes(this.#queries);
  }
  record(session: string, tx?: StoreWrite): number {
    return this.db.write((scope) => {
      const row = this.db.connection.prepare(
        "INSERT INTO session_finishes(session,time) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET time=MAX(time,excluded.time) RETURNING time",
      ).get(key(session), this.now())!;
      const time = Number(row.time);
      this.changed({ session, time }, scope);
      return time;
    }, tx);
  }
  /** Retain a proven provider terminal; duplicate/reordered observations are no-ops. */
  observe(session: string, terminal: number, tx?: StoreWrite): number {
    if (!Number.isSafeInteger(terminal) || terminal <= 0) {
      throw new TypeError("Invalid terminal token");
    }
    return this.db.write((scope) => {
      const row = this.db.connection.prepare(
        "INSERT INTO session_finishes(session,time,terminal) VALUES(?,0,?) ON CONFLICT(session) DO UPDATE SET terminal=excluded.terminal WHERE terminal<excluded.terminal RETURNING terminal",
      ).get(key(session), terminal);
      if (row) {
        this.changed({
          session,
          time: Number(row.terminal),
          terminal: Number(row.terminal),
        }, scope);
      }
      return terminal;
    }, tx);
  }
  tokens(): Record<string, number> {
    return readFinishTokens(this.#queries);
  }
}
