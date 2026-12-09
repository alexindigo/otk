// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb, type StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { key, mergeRecords, MetadataChanges } from "./metadata.ts";
import { connectionReadQueries } from "./read-projections.ts";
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
  }],
};
export type ProjectRecord = {
  directory: string;
  added: boolean;
  inactive: boolean;
  lastVisit: number;
  inactiveAt?: number;
};
export type ProjectChange = {
  user: string;
  upsert: ProjectRecord[];
  remove: string[];
};
export class Projects extends MetadataChanges<ProjectChange> {
  readonly #users = new Set<string>();
  readonly #writer?: OtkDb;
  readonly #queries: StoreQueries;
  constructor(
    source: OtkDb | StoreQueries,
    readonly now: () => number = Date.now,
  ) {
    const writer = source instanceof OtkDb ? source : undefined;
    super(writer);
    this.#writer = writer;
    this.#queries = source instanceof OtkDb
      ? connectionReadQueries(source.connection)
      : source;
  }
  get db(): OtkDb {
    if (!this.#writer) {
      throw new Error("Use the durable worker to change projects");
    }
    return this.#writer;
  }
  pendingChanges(tx: StoreWrite): ProjectChange[] {
    return this.pendingMetadata(tx);
  }
  publishCommitted(change: ProjectChange): void {
    if (this.#writer) {
      throw new Error("Direct projects publish in their transaction");
    }
    this.changed(change);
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
    return {
      directory: String(r.directory),
      added: !!r.added,
      inactive: !!r.inactive,
      lastVisit: Number(r.last_visit),
      ...(r.inactive_at === null ? {} : { inactiveAt: Number(r.inactive_at) }),
    };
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
    return this.#queries.all(
      "SELECT * FROM projects WHERE user=? ORDER BY directory",
      key(user),
    ).map((r) => this.#record(r));
  }
  get(user: string, directory: string): ProjectRecord {
    const record = this.find(user, directory);
    if (!record) throw new Error("Unknown project");
    return record;
  }
  /** Membership lookup without discovering or creating a user project. */
  find(user: string, directory: string): ProjectRecord | undefined {
    const record = this.#queries.get(
      "SELECT * FROM projects WHERE user=? AND directory=?",
      key(user),
      key(directory),
    );
    return record ? this.#record(record) : undefined;
  }
  activate(user: string, directory: string, tx?: StoreWrite): void {
    const project = this.find(user, directory);
    if (!project) this.add(user, directory, tx);
    else if (project.inactive) this.inactive(user, directory, false, tx);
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
  ): ProjectRecord {
    return this.db.write((scope) => {
      const previous = this.get(user, directory), now = this.now();
      if (previous.inactive === inactive) return previous;
      const visit = !inactive && previous.inactiveAt !== undefined
        ? previous.lastVisit + Math.max(0, now - previous.inactiveAt)
        : previous.lastVisit;
      this.db.connection.prepare(
        "UPDATE projects SET inactive=?, inactive_at=?, last_visit=? WHERE user=? AND directory=?",
      ).run(inactive ? 1 : 0, inactive ? now : null, visit, user, directory);
      const project = this.get(user, directory);
      this.#upsert(user, project, scope);
      return project;
    }, tx);
  }
  users(): string[] {
    return this.#queries.all("SELECT DISTINCT user FROM projects")
      .map((r) => String(r.user));
  }
  policies(): { user: string; directory: string; inactive: boolean }[] {
    return this.#queries.all(
      "SELECT user,directory,inactive FROM projects",
    ).map((r) => ({
      user: String(r.user),
      directory: String(r.directory),
      inactive: !!r.inactive,
    }));
  }
  /** Activity path needs no baseline SELECT; return the committed changed fact. */
  reactivate(user: string, directory: string, tx?: StoreWrite): void {
    this.db.write((scope) => {
      const now = this.now();
      const row = this.db.connection.prepare(
        "UPDATE projects SET inactive=0,last_visit=last_visit+max(0,?-coalesce(inactive_at,?)),inactive_at=NULL WHERE user=? AND directory=? AND inactive=1 RETURNING *",
      ).get(now, now, key(user), key(directory));
      if (row) this.#upsert(user, this.#record(row), scope);
    }, tx);
  }
}
