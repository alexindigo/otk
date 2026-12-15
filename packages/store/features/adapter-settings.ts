// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";

export const adapterSettingsMigrations: FeatureMigrations = {
  feature: "adapter-settings",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/adapter-settings/001.sql", import.meta.url),
  }],
};

export class AdapterSettingsStore {
  constructor(readonly db: OtkDb) {}

  list(): Map<string, boolean> {
    const settings = new Map<string, boolean>();
    for (
      const row of this.db.connection.prepare(
        "SELECT kind, enabled FROM adapter_settings ORDER BY kind",
      ).all()
    ) {
      settings.set(String(row.kind), row.enabled === 1);
    }
    return settings;
  }

  initialize(
    values: ReadonlyMap<string, boolean>,
    changed: number,
  ): Map<string, boolean> {
    const list = this.list.bind(this);
    const set = this.set.bind(this);
    return this.db.write(function initialize(tx) {
      const existing = list();
      if (existing.size) return existing;
      for (const [kind, enabled] of values) {
        set(kind, enabled, changed, tx);
      }
      return new Map(values);
    });
  }

  set(kind: string, enabled: boolean, changed: number, tx?: StoreWrite): void {
    const db = this.db;
    db.write(function save() {
      db.connection.prepare(
        `INSERT INTO adapter_settings(kind, enabled, changed) VALUES(?, ?, ?)
         ON CONFLICT(kind) DO UPDATE SET enabled = excluded.enabled, changed = excluded.changed
         WHERE adapter_settings.enabled <> excluded.enabled`,
      ).run(kind, Number(enabled), changed);
    }, tx);
  }
}
