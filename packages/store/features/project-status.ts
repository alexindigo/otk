// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key } from "./metadata.ts";

export const projectStatusMigrations: FeatureMigrations = {
  feature: "project-status",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/project-status/001.sql", import.meta.url),
  }],
};

export interface StoredProjectStatus {
  state: string;
  since: number;
}

/** Per-user, per-directory persisted time of each project's last status change. */
export class ProjectStatusStore {
  constructor(readonly db: OtkDb) {}

  list(user: string): Map<string, StoredProjectStatus> {
    const rows = this.db.connection.prepare(
      "SELECT directory, state, since FROM project_status_changes WHERE user=?",
    ).all(key(user));
    const result = new Map<string, StoredProjectStatus>();
    for (const row of rows) {
      const state = String(row.state);
      const since = Number(row.since);
      if (state.length > 0 && Number.isSafeInteger(since) && since > 0) {
        result.set(String(row.directory), { state, since });
      }
    }
    return result;
  }

  set(
    user: string,
    directory: string,
    state: string,
    since: number,
    tx?: StoreWrite,
  ): void {
    const whole = Math.floor(since);
    if (!Number.isSafeInteger(whole) || whole <= 0) {
      throw new TypeError(`Invalid project status timestamp: ${since}`);
    }
    this.db.write(() => {
      this.db.connection.prepare(
        `INSERT INTO project_status_changes(user, directory, state, since)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(user, directory) DO UPDATE SET
           state=excluded.state,
           since=excluded.since`,
      ).run(key(user), key(directory), key(state), whole);
    }, tx);
  }
}
