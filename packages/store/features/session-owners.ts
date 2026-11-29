// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";

export const sessionOwnersMigrations: FeatureMigrations = {
  feature: "session-owners",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/session-owners/001.sql", import.meta.url),
  }],
};

/** Durable first claims. Neither deletion nor eviction releases one. */
export class SessionOwners {
  constructor(readonly db: OtkDb) {}

  get(id: string): string | undefined {
    return this.db.connection.prepare(
      "SELECT instance_id FROM session_owners WHERE session_id=?",
    ).get(id)?.instance_id as string | undefined;
  }

  /** Check a complete witness (e.g. child and parent) before inserting any of it. */
  claim(instanceID: string, ids: readonly string[], firstSeen: number):
    | { id: string; owner: string }
    | undefined {
    return this.db.write(() => {
      const unclaimed: string[] = [];
      for (const id of new Set(ids)) {
        const owner = this.get(id);
        if (owner !== undefined && owner !== instanceID) return { id, owner };
        if (owner === undefined) unclaimed.push(id);
      }
      if (unclaimed.length) {
        const insert = this.db.connection.prepare(
          "INSERT INTO session_owners(session_id, instance_id, first_seen) VALUES(?,?,?)",
        );
        for (const id of unclaimed) insert.run(id, instanceID, firstSeen);
      }
    });
  }
}
