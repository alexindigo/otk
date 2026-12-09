// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { connectionReadQueries } from "./read-projections.ts";

export const providerSignInsMigrations: FeatureMigrations = {
  feature: "provider-signins",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/provider-signins/001.sql", import.meta.url),
  }],
};

/** Records OTK's own confirmed method choices, not native account state. */
export class ProviderSignIns {
  constructor(readonly db: OtkDb) {}

  methods(instance: string, provider: string): string[] {
    return readProviderSignIns(
      connectionReadQueries(this.db.connection),
      instance,
      provider,
    );
  }

  record(
    instance: string,
    provider: string,
    method: string,
    tx?: StoreWrite,
  ): void {
    this.db.write(() =>
      this.db.connection.prepare(
        `INSERT INTO provider_signins(instance, provider, method, sequence)
         VALUES(?, ?, ?, 1 + COALESCE((SELECT MAX(sequence) FROM provider_signins
                                     WHERE instance=? AND provider=?), 0))
         ON CONFLICT(instance, provider, method) DO UPDATE SET sequence=excluded.sequence`,
      ).run(instance, provider, method, instance, provider), tx);
  }
}

export function readProviderSignIns(
  queries: StoreQueries,
  instance: string,
  provider: string,
): string[] {
  return queries.all(
    `SELECT method FROM provider_signins
     WHERE instance=? AND provider=? ORDER BY sequence DESC`,
    instance,
    provider,
  ).map((row) => String(row.method));
}
