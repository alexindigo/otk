// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb, type StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { connectionReadQueries } from "./read-projections.ts";

export const catalogSnapshotsMigrations: FeatureMigrations = {
  feature: "catalog-snapshots",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/catalog-snapshots/001.sql", import.meta.url),
  }],
};

/** Replacement is atomic per instance, canonical directory and complete kind. */
export class CatalogSnapshots {
  readonly #writer?: OtkDb;
  readonly #queries: StoreQueries;
  constructor(source: OtkDb | StoreQueries) {
    if (source instanceof OtkDb) {
      this.#writer = source;
      this.#queries = connectionReadQueries(source.connection);
    } else this.#queries = source;
  }

  get db(): OtkDb {
    if (!this.#writer) {
      throw new Error("Use the durable worker to save catalog snapshots");
    }
    return this.#writer;
  }

  read(
    instance: string,
    directory: string,
    kind: "agents" | "models",
  ): string | undefined {
    return this.#queries.get(
      "SELECT payload FROM catalog_snapshots WHERE instance_id=? AND directory=? AND kind=?",
      instance,
      directory,
      kind,
    )?.payload as string | undefined;
  }

  /** Display metadata only, from already acquired catalogs. No lease or native read. */
  modelLabel(
    instances: readonly string[],
    owner: string | undefined,
    directory: string | undefined,
    provider: string,
    model: string,
  ): string | undefined {
    if (!instances.length) return;
    return this.#queries.get(
      `
      SELECT trim((CASE WHEN m.type = 'object' THEN m.value END) ->> 'name') AS label
      FROM catalog_snapshots AS s
      CROSS JOIN json_each(
        CASE WHEN json_valid(s.payload) THEN s.payload ELSE '{}' END, '$.providers'
      ) AS p
      CROSS JOIN json_each(
        CASE WHEN p.type = 'object' THEN p.value ELSE '{}' END, '$.models'
      ) AS m
      WHERE s.instance_id IN (SELECT value FROM json_each(?)) AND s.kind = 'models'
        AND (CASE WHEN p.type = 'object' THEN p.value END ->> 'id') = ?
        AND (CASE WHEN m.type = 'object' THEN m.value END ->> 'id') = ?
        AND json_type(CASE WHEN m.type = 'object' THEN m.value END, '$.name') = 'text'
        AND label NOT IN ('', ?)
      ORDER BY CASE WHEN s.instance_id = ? AND s.directory = ? THEN 0
                    WHEN s.instance_id = ? THEN 1 ELSE 2 END,
               s.instance_id, s.directory, p.key, m.key
      LIMIT 1
    `,
      JSON.stringify(instances),
      provider,
      model,
      model,
      owner ?? null,
      directory ?? null,
      owner ?? null,
    )?.label as string | undefined;
  }

  save(
    instance: string,
    directory: string,
    kind: "agents" | "models",
    payload: string,
    tx?: StoreWrite,
  ): void {
    const { connection } = this.db;
    this.db.write(function replaceCatalogSnapshot() {
      connection.prepare(
        `INSERT INTO catalog_snapshots VALUES (?, ?, ?, ?)
        ON CONFLICT(instance_id, directory, kind) DO UPDATE SET payload=excluded.payload
        WHERE payload<>excluded.payload`,
      ).run(instance, directory, kind, payload);
    }, tx);
  }
}
