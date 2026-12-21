// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";

export const profileInstancesMigrations: FeatureMigrations = {
  feature: "profile-instances",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/profile-instances/001.sql", import.meta.url),
  }],
};

/** A profile slot keeps the same instance identity even across process restarts. */
export class ProfileInstancesStore {
  constructor(readonly db: OtkDb) {}

  occupiedSlots(instances: ReadonlySet<string>): ReadonlySet<string> {
    const slots = new Set<string>();
    for (
      const row of this.db.connection.prepare(
        "SELECT slot, instance FROM profile_instances",
      ).all()
    ) {
      if (instances.has(String(row.instance))) slots.add(String(row.slot));
    }
    return slots;
  }

  instanceFor(profile: string, slot: string): string {
    const db = this.db;
    return db.write(function getOrRecord() {
      const recorded = db.connection.prepare(
        "SELECT instance FROM profile_instances WHERE profile=? AND slot=?",
      ).get(profile, slot);
      if (recorded) return String(recorded.instance);
      const id = crypto.randomUUID();
      db.connection.prepare(
        "INSERT INTO profile_instances(profile,slot,instance,created) VALUES (?,?,?,?)",
      ).run(profile, slot, id, Date.now());
      return id;
    });
  }

  slotsFor(profile: string): ReadonlyMap<string, string> {
    const rows = this.db.connection.prepare(
      "SELECT slot, instance FROM profile_instances WHERE profile=? ORDER BY slot ASC",
    ).all(profile);
    return new Map(
      rows.map((row) => [String(row.slot), String(row.instance)] as const),
    );
  }
}
