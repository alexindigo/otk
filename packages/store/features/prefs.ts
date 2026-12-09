// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb, type StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { Changes } from "../changes.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { connectionReadQueries } from "./read-projections.ts";

// Not in the registry or public snapshots. Updated only with a layout commit.
const layoutContinuityKey = "@otk/shell-layout-continuity";

/** Read one retired value for an upgrade, without registering or rewriting it. */
export function readRetiredPreference(
  queries: StoreQueries,
  key: string,
): unknown {
  const row = queries.get("SELECT value FROM prefs WHERE key = ?", key);
  if (typeof row?.value !== "string") return;
  try {
    return JSON.parse(row.value);
  } catch {
    return undefined;
  }
}

/** The prefs feature contributes its original schema version, independently. */
export const prefsMigrations: FeatureMigrations = {
  feature: "prefs",
  migrations: [
    { version: 1, sql: new URL("./migrations/prefs/001.sql", import.meta.url) },
  ],
};

/** Application policy; storage owns neither preference keys nor error types. */
export interface PrefsOptions<P extends object> {
  readonly defaults: Readonly<P>;
  readonly validate: (
    key: unknown,
    value: unknown,
  ) => key is Extract<keyof P, string>;
  readonly invalid: () => Error;
}

/** JSON preference persistence, validated reads/writes and change subscriptions. */
export class Prefs<P extends object> extends Changes<P> {
  readonly #writer?: OtkDb;
  readonly #queries: StoreQueries;
  constructor(source: OtkDb | StoreQueries, readonly options: PrefsOptions<P>) {
    const writer = source instanceof OtkDb ? source : undefined;
    super(writer);
    this.#writer = writer;
    this.#queries = source instanceof OtkDb
      ? connectionReadQueries(source.connection)
      : source;
  }
  get db(): OtkDb {
    if (!this.#writer) {
      throw new Error("Use the durable worker to write preferences");
    }
    return this.#writer;
  }
  publishCommitted(value: P): void {
    if (this.#writer) {
      throw new Error("Direct preferences publish in their transaction");
    }
    this.changed(value);
  }
  get(): P {
    const prefs = structuredClone(this.options.defaults) as P;
    for (
      const row of this.#queries.all("SELECT key, value FROM prefs")
    ) {
      // Retired keys do not participate in snapshots, even if malformed.
      if (!Object.hasOwn(this.options.defaults, String(row.key))) continue;
      const value: unknown = JSON.parse(String(row.value));
      if (this.options.validate(row.key, value)) {
        Object.assign(prefs, { [row.key]: value });
      }
    }
    return prefs;
  }
  readLayoutContinuity(): unknown {
    const row = this.#queries.get(
      "SELECT value FROM prefs WHERE key = ?",
      layoutContinuityKey,
    );
    return typeof row?.value === "string" ? JSON.parse(row.value) : undefined;
  }
  writeLayoutContinuity(value: object, tx: StoreWrite): void {
    this.db.write(() => this.#upsert(layoutContinuityKey, value), tx);
  }
  #upsert(key: string, value: unknown): void {
    this.db.connection.prepare(
      "INSERT INTO prefs(key,value,updated) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated=excluded.updated",
    ).run(key, JSON.stringify(value), Date.now());
  }
  set(key: unknown, value: unknown, tx?: StoreWrite): P {
    return this.db.write((scope) => {
      if (!this.options.validate(key, value)) {
        throw this.options.invalid();
      }
      this.#upsert(key, value);
      const prefs = this.get();
      this.changed(prefs, scope);
      return prefs;
    }, tx);
  }
}
