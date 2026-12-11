// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb, type StoreWrite } from "../db.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { connectionReadQueries } from "./read-projections.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key, MetadataChanges } from "./metadata.ts";

export const permissionMigrations: FeatureMigrations = {
  feature: "permissions",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/permissions/001.sql", import.meta.url),
  }, {
    version: 2,
    sql: new URL("./migrations/permissions/002.sql", import.meta.url),
  }, {
    version: 3,
    sql: new URL("./migrations/permissions/003.sql", import.meta.url),
  }, {
    version: 4,
    sql: new URL("./migrations/permissions/004.sql", import.meta.url),
  }],
};
/** Scalars/JSON are injected by the application; storage knows no wire schema. */
export type PermissionRecord = {
  id: number;
  session: string;
  requestID: string;
  request: string;
  reply: "once" | "always" | "reject";
  source: "manual" | "auto";
  owner?: string;
  /** Omitted when the journal did not capture a deciding rule. */
  rule?: string;
  message?: string;
  time: number;
  outcome: "started" | "confirmed" | "failed";
  error?: string;
  /** Application-owned public failure JSON, never inferred from old diagnostics. */
  failure?: string;
};
export type PermissionChange = {
  kind: "policy";
  scope: "session";
  id: string;
  enabled: boolean | null;
} | {
  kind: "policy";
  scope: "project";
  instance: string;
  id: string;
  enabled: boolean;
} | {
  kind: "activity";
  sessions: string[];
  requests: {
    session: string;
    requestID: string;
    outcome: PermissionRecord["outcome"];
  }[];
};
export class PermissionStore extends MetadataChanges<PermissionChange> {
  readonly #writer?: OtkDb;
  readonly #queries: StoreQueries;
  constructor(
    source: OtkDb | StoreQueries,
    readonly now: () => number = Date.now,
  ) {
    const db = source instanceof OtkDb ? source : undefined;
    super(db);
    this.#writer = db;
    this.#queries = source instanceof OtkDb
      ? connectionReadQueries(source.connection)
      : source;
  }
  get db(): OtkDb {
    if (!this.#writer) {
      throw new Error("Use the durable worker to write approval state");
    }
    return this.#writer;
  }
  publishCommitted(change: PermissionChange): void {
    if (this.#writer) {
      throw new Error("Direct permissions publish in their transaction");
    }
    this.changed(change);
  }
  pendingChanges(tx: StoreWrite): PermissionChange[] {
    return this.pendingMetadata(tx);
  }
  protected override changeKey(change: PermissionChange): string {
    return change.kind === "policy"
      ? JSON.stringify([
        "policy",
        change.scope,
        change.scope === "project" ? change.instance : null,
        change.id,
      ])
      : "activity";
  }
  protected override mergeChanges(
    before: PermissionChange,
    after: PermissionChange,
  ): PermissionChange {
    if (before.kind !== "activity" || after.kind !== "activity") return after;
    const requests = new Map(
      before.requests.map((
        request,
      ) => [JSON.stringify([request.session, request.requestID]), request]),
    );
    for (const request of after.requests) {
      requests.set(
        JSON.stringify([request.session, request.requestID]),
        request,
      );
    }
    return {
      kind: "activity",
      sessions: [...new Set([...before.sessions, ...after.sessions])],
      requests: [...requests.values()],
    };
  }
  enabled(): string[] {
    return this.#queries.all(
      "SELECT session FROM permission_auto ORDER BY session",
    ).map((r) => String(r.session));
  }
  sessionPolicy(session: string): boolean | undefined {
    const row = this.#queries.get(
      "SELECT 1 AS enabled FROM permission_auto WHERE session=? UNION ALL SELECT 0 AS enabled FROM permission_ask WHERE session=? LIMIT 1",
      key(session),
      session,
    );
    return row === undefined ? undefined : !!row.enabled;
  }
  projectPolicy(instance: string, project: string): boolean {
    return !!this.#queries.get(
      "SELECT enabled FROM permission_project WHERE instance=? AND project=?",
      key(instance),
      key(project),
    )?.enabled;
  }
  policies(): {
    session: Map<string, boolean>;
    project: Map<string, Map<string, boolean>>;
  } {
    const project = new Map<string, Map<string, boolean>>();
    for (
      const row of this.#queries.all(
        "SELECT instance, project, enabled FROM permission_project",
      )
    ) {
      const instance = String(row.instance);
      let choices = project.get(instance);
      if (!choices) project.set(instance, choices = new Map());
      choices.set(String(row.project), !!row.enabled);
    }
    return {
      session: new Map(
        this.#queries.all(
          "SELECT session, 1 AS enabled FROM permission_auto UNION ALL SELECT session, 0 AS enabled FROM permission_ask",
        ).map((row) => [String(row.session), !!row.enabled]),
      ),
      project,
    };
  }
  setAuto(session: string, enabled: boolean | null, tx?: StoreWrite): void {
    this.db.write((scope) => {
      key(session);
      let changed = false;
      for (
        const [table, choice] of [["permission_auto", true], [
          "permission_ask",
          false,
        ]] as const
      ) {
        const result = this.db.connection.prepare(
          enabled === choice
            ? `INSERT OR IGNORE INTO ${table} VALUES(?)`
            : `DELETE FROM ${table} WHERE session=?`,
        ).run(session);
        changed ||= !!result.changes;
      }
      if (changed) {
        this.changed(
          { kind: "policy", scope: "session", id: session, enabled },
          scope,
        );
      }
    }, tx);
  }
  setProject(
    instance: string,
    project: string,
    enabled: boolean,
    tx?: StoreWrite,
  ): void {
    this.db.write((scope) => {
      const result = this.db.connection.prepare(
        "INSERT INTO permission_project(instance,project,enabled) VALUES(?,?,?) ON CONFLICT(instance,project) DO UPDATE SET enabled=excluded.enabled WHERE enabled<>excluded.enabled",
      ).run(key(instance), key(project), Number(enabled));
      if (result.changes) {
        this.changed(
          { kind: "policy", scope: "project", instance, id: project, enabled },
          scope,
        );
      }
    }, tx);
  }
  confirmed(session: string, requestID: string): boolean {
    return !!this.#queries.get(
      "SELECT 1 FROM permission_activity WHERE session=? AND request_id=? AND outcome='confirmed' LIMIT 1",
      key(session),
      key(requestID),
    );
  }
  unconfirmed(session: string, requestID: string): boolean {
    return !!this.#queries.get(
      "SELECT 1 FROM permission_activity WHERE session=? AND request_id=? AND outcome='started' LIMIT 1",
      key(session),
      key(requestID),
    );
  }
  /** An interrupted manual dispatch can only rejoin its own journal row. */
  manualStart(
    session: string,
    requestID: string,
    owner: string,
    reply: PermissionRecord["reply"],
  ): number | undefined {
    const rows = this.#queries.all(
      "SELECT id,owner,source,reply FROM permission_activity WHERE session=? AND request_id=? AND outcome='started' ORDER BY id LIMIT 2",
      key(session),
      key(requestID),
    );
    const [row] = rows;
    return rows.length === 1 && row.owner === key(owner) &&
        row.source === "manual" && row.reply === reply
      ? Number(row.id)
      : undefined;
  }
  /** One scalar set read for newly encountered requests; no request bodies. */
  states(
    requests: readonly { session: string; requestID: string }[],
  ): Record<string, "started" | "confirmed" | undefined> {
    if (!requests.length) return {};
    const rows = this.#queries.all(
      "SELECT a.session,a.request_id,MAX(a.outcome='confirmed') AS confirmed FROM permission_activity a JOIN json_each(?) wanted ON a.session=json_extract(wanted.value,'$.session') AND a.request_id=json_extract(wanted.value,'$.requestID') WHERE a.outcome IN ('started','confirmed') GROUP BY a.session,a.request_id",
      JSON.stringify(requests),
    );
    return Object.fromEntries(
      rows.map((
        row,
      ) => [
        JSON.stringify([row.session, row.request_id]),
        Number(row.confirmed) ? "confirmed" : "started",
      ]),
    );
  }
  start(
    input: Omit<
      PermissionRecord,
      "id" | "time" | "outcome" | "error" | "failure"
    >,
    ancestors: string[] = [],
    tx?: StoreWrite,
  ): number {
    return this.db.write((scope) => {
      const family = [...new Set([key(input.session), ...ancestors.map(key)])];
      const result = this.db.connection.prepare(
        "INSERT INTO permission_activity(session,request_id,request,reply,source,owner,message,time,outcome,rule) VALUES(?,?,?,?,?,?,?,?,'started',?)",
      ).run(
        key(input.session),
        key(input.requestID),
        input.request,
        input.reply,
        input.source,
        input.owner ?? null,
        input.message ?? null,
        this.now(),
        input.rule ?? null,
      );
      const id = Number(result.lastInsertRowid);
      const link = this.db.connection.prepare(
        "INSERT INTO permission_activity_family(session,activity) VALUES(?,?)",
      );
      for (const session of family) link.run(session, id);
      this.changed({
        kind: "activity",
        sessions: family,
        requests: [{
          session: input.session,
          requestID: input.requestID,
          outcome: "started",
        }],
      }, scope);
      return id;
    }, tx);
  }
  finish(
    id: number,
    result: { outcome: "confirmed"; message?: string } | {
      outcome: "failed";
      error: string;
      failure?: string;
    },
    tx?: StoreWrite,
  ): void {
    this.db.write((scope) => {
      const update = this.db.connection.prepare(
        "UPDATE permission_activity SET outcome=?,error=?,failure=?,message=COALESCE(?,message) WHERE id=? AND outcome='started'",
      ).run(
        result.outcome,
        result.outcome === "failed" ? result.error : null,
        result.outcome === "failed" ? result.failure ?? null : null,
        result.outcome === "confirmed" ? result.message ?? null : null,
        id,
      );
      if (update.changes) {
        const sessions = this.db.connection.prepare(
          "SELECT session FROM permission_activity_family WHERE activity=? ORDER BY session",
        ).all(id).map((row) => String(row.session));
        const request = this.db.connection.prepare(
          "SELECT session,request_id FROM permission_activity WHERE id=?",
        ).get(id)!;
        this.changed({
          kind: "activity",
          sessions,
          requests: [{
            session: String(request.session),
            requestID: String(request.request_id),
            outcome: result.outcome,
          }],
        }, scope);
      }
    }, tx);
  }
  list(
    sessions: string[],
    before: number | undefined,
    limit: number,
  ): PermissionRecord[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new TypeError("Expected positive activity limit");
    }
    for (const session of sessions) key(session);
    return this.#queries.all(
      "SELECT a.* FROM permission_activity a WHERE a.id IN (SELECT activity FROM permission_activity_family WHERE session IN (SELECT value FROM json_each(?))) AND a.id<? ORDER BY a.id DESC LIMIT ?",
      JSON.stringify(sessions),
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
      .map((r) => ({
        id: Number(r.id),
        session: String(r.session),
        requestID: String(r.request_id),
        request: String(r.request),
        reply: r.reply as PermissionRecord["reply"],
        source: r.source as PermissionRecord["source"],
        owner: r.owner === null ? undefined : String(r.owner),
        ...(r.rule === null ? {} : { rule: String(r.rule) }),
        message: r.message === null ? undefined : String(r.message),
        time: Number(r.time),
        outcome: r.outcome as PermissionRecord["outcome"],
        error: r.error === null ? undefined : String(r.error),
        ...(r.failure === null ? {} : { failure: String(r.failure) }),
      }));
  }
}
