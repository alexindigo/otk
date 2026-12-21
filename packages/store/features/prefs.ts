// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson, tryParseJson } from "@otk/json";
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { Changes } from "../changes.ts";

// Not in the registry or public snapshots. Updated only with a layout commit.
const layoutContinuityKey = "@otk/shell-layout-continuity";

/** Read one retired value for an upgrade, without registering or rewriting it. */
export function readRetiredPreference(
  connection: OtkDb["connection"],
  key: string,
): unknown {
  const row = connection.prepare("SELECT value FROM prefs WHERE key = ?")
    .get(key);
  if (typeof row?.value !== "string") return;
  return tryParseJson(row.value);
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
  constructor(readonly db: OtkDb, readonly options: PrefsOptions<P>) {
    super(db);
  }
  get(): P {
    const prefs = structuredClone(this.options.defaults) as P;
    for (
      const row of this.db.connection.prepare("SELECT key, value FROM prefs")
        .all()
    ) {
      // Retired keys do not participate in snapshots, even if malformed.
      if (!Object.hasOwn(this.options.defaults, String(row.key))) continue;
      const value: unknown = parseJson(String(row.value));
      if (this.options.validate(row.key, value)) {
        Object.assign(prefs, { [row.key]: value });
      }
    }
    return prefs;
  }
  readLayoutContinuity(): unknown {
    const row = this.db.connection.prepare(
      "SELECT value FROM prefs WHERE key = ?",
    ).get(layoutContinuityKey);
    return typeof row?.value === "string" ? parseJson(row.value) : undefined;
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
