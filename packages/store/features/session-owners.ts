// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key } from "./metadata.ts";
type StoredPlacement = {
  kind:
    | "host-default"
    | "host-custom"
    | "container-default"
    | "container-custom";
  source: string;
};

export const sessionOwnersMigrations: FeatureMigrations = {
  feature: "session-owners",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/session-owners/001.sql", import.meta.url),
  }, {
    version: 2,
    sql: new URL("./migrations/session-owners/002.sql", import.meta.url),
  }, {
    version: 3,
    sql: new URL("./migrations/session-owners/003.sql", import.meta.url),
  }],
};

/** Durable first claims. Neither deletion nor eviction releases one. */
export class SessionOwners {
  constructor(readonly db: OtkDb) {}

  instances(): ReadonlySet<string> {
    const instances = new Set<string>();
    for (
      const row of this.db.connection.prepare(
        "SELECT DISTINCT instance_id FROM session_owners",
      ).all()
    ) instances.add(String(row.instance_id));
    return instances;
  }

  get(id: string): string | undefined {
    return this.db.connection.prepare(
      "SELECT instance_id FROM session_owners WHERE session_id=?",
    ).get(id)?.instance_id as string | undefined;
  }

  placement(id: string): StoredPlacement | undefined {
    const row = this.db.connection.prepare(
      "SELECT owner_kind, owner_source FROM session_owners WHERE session_id=?",
    ).get(id);
    return row?.owner_kind
      ? {
        kind: row.owner_kind as StoredPlacement["kind"],
        source: String(row.owner_source),
      }
      : undefined;
  }

  recordPlacement(id: string, instance: string, owner: StoredPlacement): void {
    this.db.write(() =>
      this.db.connection.prepare(
        "UPDATE session_owners SET owner_kind=?, owner_source=? WHERE session_id=? AND instance_id=? AND owner_kind IS NULL",
      ).run(owner.kind, owner.source, id, instance)
    );
  }

  /** Check a complete witness (e.g. child and parent) before inserting any of it. */
  claim(
    instanceID: string,
    ids: readonly string[],
    firstSeen: number,
    tx?: StoreWrite,
  ):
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
    }, tx);
  }

  /** Sessions currently owned by an instance, in claim order. */
  listByInstance(instanceID: string): string[] {
    return this.db.connection.prepare(
      "SELECT session_id FROM session_owners WHERE instance_id=? ORDER BY first_seen ASC, session_id ASC",
    ).all(key(instanceID)).map((row) => String(row.session_id));
  }

  /** Strict compare-and-swap transfer for an entire session set (e.g. one tree).
   * Throws and rolls back if any session is not currently owned by `fromInstance`. */
  transfer(
    sessionIDs: readonly string[],
    fromInstance: string,
    toInstance: string,
    tx?: StoreWrite,
  ): number {
    const source = key(fromInstance);
    const target = key(toInstance);
    if (source === target) {
      throw new TypeError("Transfer source and target instances must differ");
    }
    const ids = [...new Set(sessionIDs.map(key))];
    if (!ids.length) return 0;
    return this.db.write(() => {
      for (const id of ids) {
        const owner = this.get(id);
        if (owner !== source) {
          throw new Error(
            `Session ownership transfer mismatch for ${id}: expected ${source}, found ${
              owner ?? "unowned"
            }`,
          );
        }
      }
      const update = this.db.connection.prepare(
        "UPDATE session_owners SET instance_id=? WHERE session_id=? AND instance_id=?",
      );
      let transferred = 0;
      for (const id of ids) {
        const result = update.run(target, id, source);
        if (result.changes !== 1) {
          throw new Error(`Session ownership transfer CAS failed for ${id}`);
        }
        transferred += 1;
      }
      return transferred;
    }, tx);
  }
}
