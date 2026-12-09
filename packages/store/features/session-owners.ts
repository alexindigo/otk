// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { connectionReadQueries } from "./read-projections.ts";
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
  }],
};

export function readSessionOwner(
  queries: Pick<StoreQueries, "get">,
  id: string,
): string | undefined {
  return queries.get(
    "SELECT instance_id FROM session_owners WHERE session_id=?",
    id,
  )?.instance_id as string | undefined;
}

export function readSessionPlacement(
  queries: Pick<StoreQueries, "get">,
  id: string,
): StoredPlacement | undefined {
  const row = queries.get(
    "SELECT owner_kind, owner_source FROM session_owners WHERE session_id=?",
    id,
  );
  return row?.owner_kind
    ? {
      kind: row.owner_kind as StoredPlacement["kind"],
      source: String(row.owner_source),
    }
    : undefined;
}

/** Durable first claims. Neither deletion nor eviction releases one. */
export class SessionOwners {
  readonly #queries: StoreQueries;

  constructor(readonly db: OtkDb) {
    this.#queries = connectionReadQueries(db.connection);
  }

  get(id: string): string | undefined {
    return readSessionOwner(this.#queries, id);
  }

  placement(id: string): StoredPlacement | undefined {
    return readSessionPlacement(this.#queries, id);
  }

  recordPlacement(
    id: string,
    instance: string,
    owner: StoredPlacement,
    tx?: StoreWrite,
  ): void {
    this.db.write(() =>
      this.db.connection.prepare(
        "UPDATE session_owners SET owner_kind=?, owner_source=? WHERE session_id=? AND instance_id=? AND owner_kind IS NULL",
      ).run(owner.kind, owner.source, id, instance), tx);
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
}
