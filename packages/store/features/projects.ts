// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key, mergeRecords, MetadataChanges } from "./metadata.ts";
export const projectsMigrations: FeatureMigrations = {
  feature: "projects",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/projects/001.sql", import.meta.url),
  }, {
    version: 2,
    sql: new URL("./migrations/projects/002.sql", import.meta.url),
  }, {
    version: 3,
    sql: new URL("./migrations/projects/003.sql", import.meta.url),
  }, {
    version: 4,
    sql: new URL("./migrations/projects/004.sql", import.meta.url),
  }, {
    version: 5,
    sql: new URL("./migrations/projects/005.sql", import.meta.url),
  }],
};
export type ProjectInactivePolicy = "active" | "inactive";
export interface ProjectRecord {
  directory: string;
  added: boolean;
  inactive: boolean;
  lastVisit: number;
  inactiveAt?: number;
  policy?: ProjectInactivePolicy;
}
export interface ProjectChange {
  user: string;
  upsert: ProjectRecord[];
  remove: string[];
}
export class Projects extends MetadataChanges<ProjectChange> {
  #users = new Set<string>();
  constructor(readonly db: OtkDb, readonly now: () => number = Date.now) {
    super(db);
  }
  protected override changeKey(value: ProjectChange): string {
    return value.user;
  }
  protected override mergeChanges(
    before: ProjectChange,
    after: ProjectChange,
  ): ProjectChange {
    return {
      user: after.user,
      ...mergeRecords(before, after, (p) => p.directory),
    };
  }
  #upsert(user: string, project: ProjectRecord, tx: StoreWrite): void {
    this.changed({ user, upsert: [project], remove: [] }, tx);
  }
  #record(r: Record<string, unknown>): ProjectRecord {
    const policy = r.policy === "active" || r.policy === "inactive"
      ? r.policy
      : undefined;
    return {
      directory: String(r.directory),
      added: !!r.added,
      inactive: !!r.inactive,
      lastVisit: Number(r.last_visit),
      ...(r.inactive_at === null ? {} : { inactiveAt: Number(r.inactive_at) }),
      ...(policy ? { policy } : {}),
    };
  }
  #ensureUserRow(
    user: string,
    directory: string,
    scope: StoreWrite,
  ): { record: ProjectRecord; created: boolean } {
    this.materialize(user, scope);
    const existing = this.find(user, directory);
    if (existing) return { record: existing, created: false };
    this.db.connection.prepare(
      "INSERT INTO projects(user,directory,added,inactive,last_visit,inactive_at,policy) VALUES (?,?,0,0,?,NULL,NULL)",
    ).run(key(user), key(directory), this.now());
    return { record: this.get(user, directory), created: true };
  }
  discover(directory: string, tx?: StoreWrite): void {
    this.db.write((scope) => {
      const result = this.db.connection.prepare(
        "INSERT OR IGNORE INTO project_directories(directory,discovered) VALUES (?,?)",
      ).run(key(directory), this.now());
      if (result.changes) {
        for (const user of new Set([...this.users(), ...this.#users])) {
          this.materialize(user, scope);
        }
      }
    }, tx);
  }
  /** Identity/discovery boundary; ordinary list/get never write. */
  materialize(user: string, tx?: StoreWrite): void {
    key(user);
    this.#users.add(user);
    this.db.write((scope) => {
      const rows = this.db.connection.prepare(
        "INSERT INTO projects(user,directory,last_visit) SELECT ?,d.directory,d.discovered FROM project_directories d WHERE NOT EXISTS (SELECT 1 FROM projects p WHERE p.user=? AND p.directory=d.directory) ORDER BY d.discovered,d.directory RETURNING *",
      ).all(user, user);
      if (rows.length) {
        this.changed({
          user,
          upsert: rows.map((r) => this.#record(r)),
          remove: [],
        }, scope);
      }
    }, tx);
  }
  list(user: string): ProjectRecord[] {
    return this.db.connection.prepare(
      "SELECT * FROM projects WHERE user=? ORDER BY directory",
    ).all(key(user)).map((r) => this.#record(r));
  }
  get(user: string, directory: string): ProjectRecord {
    const query = this.db.connection.prepare(
      "SELECT * FROM projects WHERE user=? AND directory=?",
    );
    const record = query.get(key(user), key(directory));
    if (!record) throw new Error("Unknown project");
    return this.#record(record);
  }
  /** Membership lookup without discovering or creating a user project. */
  find(user: string, directory: string): ProjectRecord | undefined {
    const record = this.db.connection.prepare(
      "SELECT * FROM projects WHERE user=? AND directory=?",
    ).get(key(user), key(directory));
    return record ? this.#record(record) : undefined;
  }
  activate(
    user: string,
    directory: string,
    tx?: StoreWrite,
    options?: { explicitActive?: boolean },
  ): void {
    const project = this.find(user, directory);
    if (!project) {
      if (options?.explicitActive) {
        this.db.write((scope) => {
          this.add(user, directory, scope);
          this.inactive(user, directory, false, scope, {
            explicitActive: true,
          });
        }, tx);
      } else {
        this.add(user, directory, tx);
      }
    } else if (
      project.inactive ||
      (options?.explicitActive && project.policy !== "active")
    ) {
      this.inactive(user, directory, false, tx, options);
    }
  }
  add(user: string, directory: string, tx?: StoreWrite): ProjectRecord {
    return this.db.write((scope) => {
      this.materialize(user, scope);
      this.db.connection.prepare(
        "INSERT INTO projects(user,directory,added,last_visit) VALUES (?,?,1,?) ON CONFLICT(user,directory) DO UPDATE SET added=1",
      ).run(user, key(directory), this.now());
      const project = this.get(user, directory);
      this.#upsert(user, project, scope);
      return project;
    }, tx);
  }
  visit(user: string, directory: string, tx?: StoreWrite): ProjectRecord {
    return this.db.write((scope) => {
      this.get(user, directory);
      const now = this.now();
      this.db.connection.prepare(
        "UPDATE projects SET last_visit=?, inactive_at=CASE WHEN inactive=1 THEN ? ELSE NULL END WHERE user=? AND directory=?",
      ).run(now, now, user, directory);
      const project = this.get(user, directory);
      this.#upsert(user, project, scope);
      return project;
    }, tx);
  }
  inactive(
    user: string,
    directory: string,
    inactive: boolean,
    tx?: StoreWrite,
    options?: { explicitActive?: boolean },
  ): ProjectRecord {
    return this.db.write((scope) => {
      const { record: previous, created } = this.#ensureUserRow(
        user,
        directory,
        scope,
      );
      const now = this.now();
      const targetPolicy: ProjectInactivePolicy | null = inactive
        ? "inactive"
        : options?.explicitActive
        ? "active"
        : null;
      if (
        !created &&
        previous.inactive === inactive &&
        (previous.policy ?? null) === targetPolicy
      ) return previous;
      const visit = !inactive && previous.inactive &&
          previous.inactiveAt !== undefined
        ? previous.lastVisit + Math.max(0, now - previous.inactiveAt)
        : previous.lastVisit;
      const inactiveAt = inactive
        ? (previous.inactive ? previous.inactiveAt ?? now : now)
        : null;
      this.db.connection.prepare(
        "UPDATE projects SET inactive=?, inactive_at=?, last_visit=?, policy=? WHERE user=? AND directory=?",
      ).run(inactive ? 1 : 0, inactiveAt, visit, targetPolicy, user, directory);
      const project = this.get(user, directory);
      this.#upsert(user, project, scope);
      return project;
    }, tx);
  }
  /** Clear an explicit child active override back to inherit (`policy = NULL`)
   * without altering rows that are already neutral or explicitly inactive. */
  clearActiveOverride(
    user: string,
    directory: string,
    tx?: StoreWrite,
  ): ProjectRecord | undefined {
    return this.db.write((scope) => {
      const row = this.db.connection.prepare(
        "UPDATE projects SET policy=NULL WHERE user=? AND directory=? AND inactive=0 AND policy='active' RETURNING *",
      ).get(key(user), key(directory));
      if (!row) return undefined;
      const project = this.#record(row);
      this.#upsert(user, project, scope);
      return project;
    }, tx);
  }
  users(): string[] {
    return this.db.connection.prepare("SELECT DISTINCT user FROM projects")
      .all().map((r) => String(r.user));
  }
  policies(): {
    user: string;
    directory: string;
    inactive: boolean;
    inactiveAt?: number;
  }[] {
    return this.db.connection.prepare(
      "SELECT user,directory,inactive,inactive_at FROM projects",
    ).all().map((r) => ({
      user: String(r.user),
      directory: String(r.directory),
      inactive: !!r.inactive,
      ...(r.inactive_at === null ? {} : { inactiveAt: Number(r.inactive_at) }),
    }));
  }
  /** Activity path needs no baseline SELECT; return the committed changed fact. */
  reactivate(user: string, directory: string, tx?: StoreWrite): void {
    this.db.write((scope) => {
      const now = this.now();
      const row = this.db.connection.prepare(
        "UPDATE projects SET inactive=0,policy=NULL,last_visit=last_visit+max(0,?-coalesce(inactive_at,?)),inactive_at=NULL WHERE user=? AND directory=? AND inactive=1 RETURNING *",
      ).get(now, now, key(user), key(directory));
      if (row) this.#upsert(user, this.#record(row), scope);
    }, tx);
  }
}
