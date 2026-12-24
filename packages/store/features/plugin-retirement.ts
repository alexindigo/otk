// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";

export const pluginRetirementMigrations: FeatureMigrations = {
  feature: "plugin-retirement",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/plugin-retirement/001.sql", import.meta.url),
  }],
};

/** Removes plugin namespaces whose records have another owner, once each. */
export class PluginRetirements {
  constructor(readonly db: OtkDb) {}

  completed(namespace: string): boolean {
    return !!this.db.connection.prepare(
      "SELECT 1 FROM plugin_retirements WHERE namespace=?",
    ).get(namespace);
  }

  /** Remove the first `limit` records. The first one left is where the next
   * call resumes; the call that finds fewer than `limit` completes for good. */
  removeBatch(
    namespace: string,
    limit: number,
  ): { removed: number; completed: boolean } {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError("Expected positive plugin retirement limit");
    }
    const db = this.db;
    return db.write(() => {
      if (this.completed(namespace)) return { removed: 0, completed: true };
      const keys = db.connection.prepare(
        "SELECT key FROM plugin_storage WHERE namespace=? ORDER BY key LIMIT ?",
      ).all(namespace, limit);
      const last = keys.at(-1);
      const removed = last
        ? Number(
          db.connection.prepare(
            "DELETE FROM plugin_storage WHERE namespace=? AND key<=?",
          ).run(namespace, last.key).changes,
        )
        : 0;
      const completed = keys.length < limit;
      if (completed) {
        db.connection.prepare(
          "INSERT INTO plugin_retirements(namespace,completed) VALUES(?,?)",
        ).run(namespace, Date.now());
      }
      return { removed, completed };
    });
  }
}
