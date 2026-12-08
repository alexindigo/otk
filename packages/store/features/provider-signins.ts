// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";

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
    return this.db.connection.prepare(
      `SELECT method FROM provider_signins
       WHERE instance=? AND provider=? ORDER BY sequence DESC`,
    ).all(instance, provider).map((row) => String(row.method));
  }

  record(instance: string, provider: string, method: string): void {
    this.db.write(() =>
      this.db.connection.prepare(
        `INSERT INTO provider_signins(instance, provider, method, sequence)
         VALUES(?, ?, ?, 1 + COALESCE((SELECT MAX(sequence) FROM provider_signins
                                     WHERE instance=? AND provider=?), 0))
         ON CONFLICT(instance, provider, method) DO UPDATE SET sequence=excluded.sequence`,
      ).run(instance, provider, method, instance, provider)
    );
  }
}
