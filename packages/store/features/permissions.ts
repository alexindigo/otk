// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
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
  }, {
    version: 5,
    sql: new URL("./migrations/permissions/005.sql", import.meta.url),
  }, {
    version: 6,
    sql: new URL("./migrations/permissions/006.sql", import.meta.url),
  }],
};
/** Scalars/JSON are injected by the application; storage knows no wire schema. */
export interface PermissionRecord {
  id: number;
  session: string;
  requestID: string;
  request: string;
  reply: "once" | "always" | "reject" | "option";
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
}
export type PermissionJournalState =
  | "started"
  | "confirmed"
  | "orphaned-auto"
  | undefined;

export const DEFAULT_PERMISSION_ACTIVITY_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_PERMISSION_ACTIVITY_KEEP_LATEST = 20_000;
export const DEFAULT_PERMISSION_ACTIVITY_MIN_COUNT_AGE_MS = 60 * 60 * 1000;
export const DEFAULT_PERMISSION_ACTIVITY_PRUNE_BATCH = 256;

export type PermissionActivityPruneCandidate = Readonly<
  Pick<
    PermissionRecord,
    "id" | "session" | "requestID" | "source" | "outcome" | "time"
  >
>;

export interface PermissionActivityRetentionPolicy {
  readonly beforeTimeMs: number;
  readonly countEligible: boolean;
  readonly minCountAgeBeforeTimeMs?: number;
  readonly excludeSessions?: ReadonlySet<string>;
  readonly excludeRequests?: ReadonlySet<string>;
}

export interface PermissionActivityPruneOptions {
  readonly beforeID: number;
  readonly beforeTimeMs: number;
  readonly seenBefore: number;
  readonly keepLatest: number;
  readonly allowCountPrune?: boolean;
  readonly minCountAgeBeforeTimeMs?: number;
  readonly limit?: number;
  readonly excludeSessions?: ReadonlySet<string>;
  readonly excludeRequests?: ReadonlySet<string>;
}

export interface PermissionActivityPruneResult {
  readonly deleted: number;
  readonly scanned: number;
  readonly nextBeforeID: number;
  readonly nextSeen: number;
  readonly done: boolean;
}

export function isPrunableSettledActivity(
  row: PermissionActivityPruneCandidate,
  policy: PermissionActivityRetentionPolicy,
): boolean {
  if (row.outcome === "started") return false;
  if (row.outcome === "failed" && row.source === "manual") return false;
  if (policy.excludeSessions?.has(row.session)) return false;
  if (
    policy.excludeRequests?.has(JSON.stringify([row.session, row.requestID]))
  ) return false;
  if (row.time < policy.beforeTimeMs) return true;
  if (!policy.countEligible) return false;
  return policy.minCountAgeBeforeTimeMs === undefined ||
    row.time < policy.minCountAgeBeforeTimeMs;
}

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
  constructor(readonly db: OtkDb, readonly now: () => number = Date.now) {
    super(db);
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
    return this.db.connection.prepare(
      "SELECT session FROM permission_auto ORDER BY session",
    ).all().map((r) => String(r.session));
  }
  sessionPolicy(session: string): boolean | undefined {
    const row = this.db.connection.prepare(
      "SELECT 1 AS enabled FROM permission_auto WHERE session=? UNION ALL SELECT 0 AS enabled FROM permission_ask WHERE session=? LIMIT 1",
    ).get(key(session), session);
    return row === undefined ? undefined : !!row.enabled;
  }
  projectPolicy(instance: string, project: string): boolean {
    return this.projectChoice(instance, project) === true;
  }
  projectChoice(instance: string, project: string): boolean | undefined {
    const row = this.db.connection.prepare(
      "SELECT enabled FROM permission_project WHERE instance=? AND project=?",
    ).get(key(instance), key(project));
    return row === undefined ? undefined : !!row.enabled;
  }
  policies(): {
    session: Map<string, boolean>;
    project: Map<string, Map<string, boolean>>;
  } {
    const project = new Map<string, Map<string, boolean>>();
    for (
      const row of this.db.connection.prepare(
        "SELECT instance, project, enabled FROM permission_project",
      ).all()
    ) {
      const instance = String(row.instance);
      let choices = project.get(instance);
      if (!choices) project.set(instance, choices = new Map());
      choices.set(String(row.project), !!row.enabled);
    }
    return {
      session: new Map(
        this.db.connection.prepare(
          "SELECT session, 1 AS enabled FROM permission_auto UNION ALL SELECT session, 0 AS enabled FROM permission_ask",
        ).all().map((row) => [String(row.session), !!row.enabled]),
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
  /** Copy project auto-approval policies to a replacement instance, firing
   * `MetadataChanges` notifications for each newly copied row. */
  copyInstanceProjects(
    fromInstance: string,
    toInstance: string,
    tx?: StoreWrite,
  ): number {
    const source = key(fromInstance);
    const target = key(toInstance);
    if (source === target) return 0;
    return this.db.write((scope) => {
      const rows = this.db.connection.prepare(
        "SELECT project, enabled FROM permission_project WHERE instance=? ORDER BY project",
      ).all(source);
      const insert = this.db.connection.prepare(
        "INSERT OR IGNORE INTO permission_project(instance,project,enabled) VALUES(?,?,?)",
      );
      let copied = 0;
      for (const row of rows) {
        const project = String(row.project);
        const enabled = !!row.enabled;
        const result = insert.run(target, project, Number(enabled));
        if (result.changes) {
          copied += 1;
          this.changed(
            {
              kind: "policy",
              scope: "project",
              instance: target,
              id: project,
              enabled,
            },
            scope,
          );
        }
      }
      return copied;
    }, tx);
  }
  confirmed(session: string, requestID: string): boolean {
    return !!this.db.connection.prepare(
      "SELECT 1 FROM permission_activity WHERE session=? AND request_id=? AND outcome='confirmed' LIMIT 1",
    ).get(key(session), key(requestID));
  }
  unconfirmed(session: string, requestID: string): boolean {
    return !!this.db.connection.prepare(
      "SELECT 1 FROM permission_activity WHERE session=? AND request_id=? AND outcome='started' LIMIT 1",
    ).get(key(session), key(requestID));
  }
  /** Highest persisted activity ID, using SQLite's primary-key MAX lookup. */
  latestActivityID(): number {
    const row = this.db.connection.prepare(
      "SELECT COALESCE(MAX(id), 0) AS id FROM permission_activity",
    ).get();
    return Number(row?.id ?? 0);
  }
  /** Scan one bounded PK page; never acquire a write lock for ineligible rows. */
  pruneSettledActivityBatch(
    options: PermissionActivityPruneOptions,
  ): PermissionActivityPruneResult {
    const limit = options.limit ?? DEFAULT_PERMISSION_ACTIVITY_PRUNE_BATCH;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError("Expected positive activity prune limit");
    }
    if (!Number.isSafeInteger(options.keepLatest) || options.keepLatest < 0) {
      throw new TypeError("Expected non-negative activity keepLatest");
    }
    const rows = this.db.connection.prepare(
      "SELECT id, session, request_id, source, outcome, time FROM permission_activity WHERE id < ? ORDER BY id DESC LIMIT ?",
    ).all(options.beforeID, limit);
    if (!rows.length) {
      return {
        deleted: 0,
        scanned: 0,
        nextBeforeID: options.beforeID,
        nextSeen: options.seenBefore,
        done: true,
      };
    }
    const candidates: PermissionActivityPruneCandidate[] = rows.map((row) => ({
      id: Number(row.id),
      session: String(row.session),
      requestID: String(row.request_id),
      source: row.source as PermissionRecord["source"],
      outcome: row.outcome as PermissionRecord["outcome"],
      time: Number(row.time),
    }));
    const nextBeforeID = candidates.at(-1)!.id;
    const allowCountPrune = options.allowCountPrune ?? true;
    const mayCountPrune = allowCountPrune &&
      options.seenBefore + candidates.length - 1 >= options.keepLatest;
    const policy = {
      beforeTimeMs: options.beforeTimeMs,
      minCountAgeBeforeTimeMs: options.minCountAgeBeforeTimeMs,
      excludeSessions: options.excludeSessions,
      excludeRequests: options.excludeRequests,
    };
    if (
      !candidates.some((row) =>
        isPrunableSettledActivity(row, {
          ...policy,
          countEligible: mayCountPrune,
        })
      )
    ) {
      return {
        deleted: 0,
        scanned: candidates.length,
        nextBeforeID,
        nextSeen: options.seenBefore + candidates.length,
        done: candidates.length < limit,
      };
    }
    const result = this.db.write(() => {
      const hasBlocking = this.db.connection.prepare(
        "SELECT 1 FROM permission_activity WHERE session=? AND request_id=? AND outcome IN ('started','failed') AND (outcome='started' OR source='manual') LIMIT 1",
      );
      const prunableIDs: number[] = [];
      let seen = options.seenBefore;
      for (const row of candidates) {
        if (
          !isPrunableSettledActivity(row, {
            ...policy,
            countEligible: allowCountPrune && seen >= options.keepLatest,
          })
        ) {
          seen++;
          continue;
        }
        if (
          row.outcome === "confirmed" &&
          hasBlocking.get(row.session, row.requestID)
        ) {
          seen++;
          continue;
        }
        prunableIDs.push(row.id);
      }
      if (prunableIDs.length) {
        const idsJson = JSON.stringify(prunableIDs);
        this.db.connection.prepare(
          "DELETE FROM permission_activity_family WHERE activity IN (SELECT value FROM json_each(?))",
        ).run(idsJson);
        this.db.connection.prepare(
          "DELETE FROM permission_activity WHERE id IN (SELECT value FROM json_each(?))",
        ).run(idsJson);
      }
      return { deleted: prunableIDs.length, nextSeen: seen };
    });
    return {
      ...result,
      scanned: candidates.length,
      nextBeforeID,
      done: candidates.length < limit,
    };
  }
  unconfirmedManual(session: string, requestID: string): boolean {
    return !!this.db.connection.prepare(
      "SELECT 1 FROM permission_activity WHERE session=? AND request_id=? AND outcome='started' AND source='manual' LIMIT 1",
    ).get(key(session), key(requestID));
  }
  /** An interrupted manual dispatch can only rejoin its own journal row. */
  manualStart(
    session: string,
    requestID: string,
    owner: string,
    reply: PermissionRecord["reply"],
  ): number | undefined {
    const rows = this.db.connection.prepare(
      "SELECT id,owner,source,reply FROM permission_activity WHERE session=? AND request_id=? AND outcome='started' ORDER BY id LIMIT 2",
    ).all(key(session), key(requestID));
    const [row] = rows;
    return rows.length === 1 && row.owner === key(owner) &&
        row.source === "manual" && row.reply === reply
      ? Number(row.id)
      : undefined;
  }
  /** One scalar set read for newly encountered requests; no request bodies.
   * A positive watermark distinguishes solely pre-boot automatic starts. */
  states(
    requests: readonly { session: string; requestID: string }[],
    bootWatermark = 0,
  ): Record<string, PermissionJournalState> {
    if (!requests.length) return {};
    const rows = this.db.connection.prepare(
      "SELECT a.session,a.request_id,MAX(a.outcome='confirmed') AS confirmed,MAX((a.outcome='started' AND (a.source<>'auto' OR a.id>?)) OR (a.outcome='failed' AND a.source='manual')) AS blocking_started,MAX(a.outcome='started' AND a.source='auto' AND a.id<=?) AS orphaned_auto FROM permission_activity a JOIN json_each(?) wanted ON a.session=json_extract(wanted.value,'$.session') AND a.request_id=json_extract(wanted.value,'$.requestID') WHERE a.outcome IN ('started','confirmed','failed') GROUP BY a.session,a.request_id",
    ).all(bootWatermark, bootWatermark, JSON.stringify(requests));
    return Object.fromEntries(
      rows.map((
        row,
      ) => [
        JSON.stringify([row.session, row.request_id]),
        Number(row.confirmed)
          ? "confirmed"
          : Number(row.blocking_started)
          ? "started"
          : Number(row.orphaned_auto)
          ? "orphaned-auto"
          : undefined,
      ]),
    );
  }
  /** Retire automatic starts, optionally bounded by the caller's boot watermark. */
  retireAutoStarts(
    session: string,
    requestID: string,
    result: { error: string; failure?: string; maxID?: number },
    tx?: StoreWrite,
  ): number {
    return this.db.write((scope) => {
      const s = key(session), r = key(requestID);
      const rows = result.maxID === undefined
        ? this.db.connection.prepare(
          "SELECT id FROM permission_activity WHERE session=? AND request_id=? AND source='auto' AND outcome='started' ORDER BY id",
        ).all(s, r)
        : this.db.connection.prepare(
          "SELECT id FROM permission_activity WHERE session=? AND request_id=? AND source='auto' AND outcome='started' AND id<=? ORDER BY id",
        ).all(s, r, result.maxID);
      if (!rows.length) return 0;
      const update = this.db.connection.prepare(
        "UPDATE permission_activity SET outcome='failed',error=?,failure=? WHERE id=? AND source='auto' AND outcome='started'",
      );
      const familyStmt = this.db.connection.prepare(
        "SELECT session FROM permission_activity_family WHERE activity=? ORDER BY session",
      );
      const sessions = new Set<string>();
      let retired = 0;
      for (const row of rows) {
        const id = Number(row.id);
        const changed = update.run(result.error, result.failure ?? null, id);
        if (!changed.changes) continue;
        retired++;
        for (const member of familyStmt.all(id)) {
          sessions.add(String(member.session));
        }
      }
      if (retired) {
        this.changed({
          kind: "activity",
          sessions: [...sessions].sort(),
          requests: [{ session: s, requestID: r, outcome: "failed" }],
        }, scope);
      }
      return retired;
    }, tx);
  }
  /** Retire one exact automatic started row without touching any other start. */
  retireAutoStartByID(
    id: number,
    session: string,
    requestID: string,
    result: { error: string; failure?: string },
    tx?: StoreWrite,
  ): boolean {
    return this.db.write((scope) => {
      const s = key(session), r = key(requestID);
      const changed = this.db.connection.prepare(
        "UPDATE permission_activity SET outcome='failed',error=?,failure=? WHERE id=? AND session=? AND request_id=? AND source='auto' AND outcome='started'",
      ).run(result.error, result.failure ?? null, id, s, r);
      if (!changed.changes) return false;
      const sessions = this.db.connection.prepare(
        "SELECT session FROM permission_activity_family WHERE activity=? ORDER BY session",
      ).all(id).map((row) => String(row.session));
      this.changed({
        kind: "activity",
        sessions,
        requests: [{ session: s, requestID: r, outcome: "failed" }],
      }, scope);
      return true;
    }, tx);
  }
  /** Confirm one exact automatic start after authoritative settlement proof. */
  confirmAutoStartByID(
    id: number,
    session: string,
    requestID: string,
    tx?: StoreWrite,
  ): boolean {
    return this.db.write((scope) => {
      const s = key(session), r = key(requestID);
      const changed = this.db.connection.prepare(
        "UPDATE permission_activity SET outcome='confirmed',error=NULL,failure=NULL WHERE id=? AND session=? AND request_id=? AND source='auto' AND outcome='started'",
      ).run(id, s, r);
      if (!changed.changes) return false;
      const sessions = this.db.connection.prepare(
        "SELECT session FROM permission_activity_family WHERE activity=? ORDER BY session",
      ).all(id).map((row) => String(row.session));
      this.changed({
        kind: "activity",
        sessions,
        requests: [{ session: s, requestID: r, outcome: "confirmed" }],
      }, scope);
      return true;
    }, tx);
  }
  /** Retire the exact interrupted manual start for one request owner so a fresh
   * manual intent can take over after exact native proof that the ask remains pending. */
  retireManualStart(
    session: string,
    requestID: string,
    owner: string,
    result: { error: string; failure?: string },
    tx?: StoreWrite,
  ): number {
    return this.db.write((scope) => {
      const s = key(session), r = key(requestID), o = key(owner);
      const rows = this.db.connection.prepare(
        "SELECT id FROM permission_activity WHERE session=? AND request_id=? AND outcome='started' AND source='manual' AND owner=? ORDER BY id",
      ).all(s, r, o);
      if (!rows.length) return 0;
      const update = this.db.connection.prepare(
        "UPDATE permission_activity SET outcome='failed',error=?,failure=? WHERE id=? AND source='manual' AND outcome='started' AND owner=?",
      );
      const familyStmt = this.db.connection.prepare(
        "SELECT session FROM permission_activity_family WHERE activity=? ORDER BY session",
      );
      const sessions = new Set<string>();
      let retired = 0;
      for (const row of rows) {
        const id = Number(row.id);
        const changed = update.run(result.error, result.failure ?? null, id, o);
        if (!changed.changes) continue;
        retired++;
        for (const member of familyStmt.all(id)) {
          sessions.add(String(member.session));
        }
      }
      if (retired) {
        this.changed({
          kind: "activity",
          sessions: [...sessions].sort(),
          requests: [{ session: s, requestID: r, outcome: "failed" }],
        }, scope);
      }
      return retired;
    }, tx);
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
    return this.db.connection.prepare(
      "SELECT a.* FROM permission_activity a JOIN (SELECT DISTINCT activity FROM permission_activity_family WHERE session IN (SELECT value FROM json_each(?)) AND activity < ? ORDER BY activity DESC LIMIT ?) f ON a.id = f.activity ORDER BY a.id DESC",
    ).all(JSON.stringify(sessions), before ?? Number.MAX_SAFE_INTEGER, limit)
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
