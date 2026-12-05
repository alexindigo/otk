// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";

export const catalogSnapshotsMigrations: FeatureMigrations = {
  feature: "catalog-snapshots",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/catalog-snapshots/001.sql", import.meta.url),
  }],
};

/** Replacement is atomic per instance, canonical directory and complete kind. */
export class CatalogSnapshots {
  constructor(readonly db: OtkDb) {}

  read(
    instance: string,
    directory: string,
    kind: "agents" | "models",
  ): string | undefined {
    return this.db.connection.prepare(
      "SELECT payload FROM catalog_snapshots WHERE instance_id=? AND directory=? AND kind=?",
    ).get(instance, directory, kind)?.payload as string | undefined;
  }

  save(
    instance: string,
    directory: string,
    kind: "agents" | "models",
    payload: string,
  ): void {
    this.db.write(() => {
      this.db.connection.prepare(
        `INSERT INTO catalog_snapshots VALUES (?, ?, ?, ?)
        ON CONFLICT(instance_id, directory, kind) DO UPDATE SET payload=excluded.payload
        WHERE payload<>excluded.payload`,
      ).run(instance, directory, kind, payload);
    });
  }
}
