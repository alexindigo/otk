// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key, MetadataChanges } from "./metadata.ts";

export const computeTargetsMigrations: FeatureMigrations = {
  feature: "compute-targets",
  migrations: [
    {
      version: 1,
      sql: new URL("./migrations/compute-targets/001.sql", import.meta.url),
    },
    {
      version: 2,
      sql: new URL("./migrations/compute-targets/002.sql", import.meta.url),
    },
  ],
};

export type StoredTargetScopeKind = "program" | "project" | "other";

export type StoredTargetMode = "static" | "pool";

export type StoredForkState = "creating" | "ready" | "destroying" | "failed";

export interface StoredTargetScope {
  readonly kind: StoredTargetScopeKind;
  readonly id: string;
}

export interface StoredComputeTarget {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly mode: StoredTargetMode;
  readonly config: Record<string, unknown>;
  readonly capabilities: Record<string, unknown>;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StoredTargetUpsertInput {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly mode?: StoredTargetMode;
  readonly config: Readonly<Record<string, unknown>>;
  readonly capabilities: Readonly<Record<string, unknown>>;
}

export interface StoredTargetScopeGrant {
  readonly scope: StoredTargetScope;
  readonly targetID: string;
  readonly grantedAt: number;
}

export interface StoredTargetFork {
  readonly id: string;
  readonly poolID: string;
  readonly provider: string;
  readonly externalRef?: string;
  readonly state: StoredForkState;
  readonly ownerScope: StoredTargetScope;
  readonly label: string;
  readonly config: Record<string, unknown>;
  readonly destroyMeta: Record<string, unknown>;
  readonly ttlExpiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ReserveForkIntentInput {
  readonly id: string;
  readonly poolID: string;
  readonly provider: string;
  readonly ownerScope: StoredTargetScope;
  readonly label: string;
  readonly ttlExpiresAt: number;
  readonly maxPoolInstances: number;
  readonly maxScopeInstances: number;
  readonly initialDestroyMeta?: Readonly<Record<string, unknown>>;
}

export type ReserveForkIntentResult =
  | { readonly ok: true; readonly fork: StoredTargetFork }
  | {
    readonly ok: false;
    readonly reason:
      | "pool_missing"
      | "not_a_pool"
      | "pool_limit"
      | "scope_limit";
  };

export interface ListForksFilter {
  readonly poolID?: string;
  readonly ownerScope?: StoredTargetScope;
  readonly state?: StoredForkState;
}

function targetRecord(row: Record<string, unknown>): StoredComputeTarget {
  return {
    id: String(row.id),
    label: String(row.label),
    provider: String(row.provider),
    mode: row.mode === "pool" ? "pool" : "static",
    config: parseJson(String(row.config_json)) as Record<string, unknown>,
    capabilities: parseJson(String(row.capabilities_json)) as Record<
      string,
      unknown
    >,
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function grantRecord(row: Record<string, unknown>): StoredTargetScopeGrant {
  return {
    scope: {
      kind: String(row.scope_kind) as StoredTargetScopeKind,
      id: String(row.scope_id),
    },
    targetID: String(row.target_id),
    grantedAt: Number(row.granted_at),
  };
}

function forkRecord(row: Record<string, unknown>): StoredTargetFork {
  return {
    id: String(row.id),
    poolID: String(row.pool_id),
    provider: String(row.provider),
    ...(row.external_ref !== null && row.external_ref !== undefined
      ? { externalRef: String(row.external_ref) }
      : {}),
    state: String(row.state) as StoredForkState,
    ownerScope: {
      kind: String(row.owner_scope_kind) as StoredTargetScopeKind,
      id: String(row.owner_scope_id),
    },
    label: String(row.label),
    config: parseJson(String(row.config_json)) as Record<string, unknown>,
    destroyMeta: parseJson(String(row.destroy_meta_json)) as Record<
      string,
      unknown
    >,
    ttlExpiresAt: Number(row.ttl_expires_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function checkScopeKind(kind: string): StoredTargetScopeKind {
  if (kind === "program" || kind === "project" || kind === "other") return kind;
  throw new TypeError(`Invalid compute target scope kind: ${kind}`);
}

function checkTargetMode(mode: string | undefined): StoredTargetMode {
  if (mode === undefined || mode === "static") return "static";
  if (mode === "pool") return "pool";
  throw new TypeError(`Invalid compute target mode: ${mode}`);
}

function checkForkState(state: string): StoredForkState {
  if (
    state === "creating" || state === "ready" || state === "destroying" ||
    state === "failed"
  ) {
    return state;
  }
  throw new TypeError(`Invalid compute target fork state: ${state}`);
}

/** Durable registry of compute targets, scope grants, and ephemeral pool forks. */
export class ComputeTargetsStore extends MetadataChanges {
  constructor(readonly db: OtkDb, readonly clock = Date.now) {
    super(db);
  }

  /** Durable installation identifier for tagging managed pool resources. */
  installation(): string {
    const current = this.db.connection.prepare(
      "SELECT id FROM compute_targets_installation",
    ).get();
    if (current) return String(current.id);
    const id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    return this.db.write(() => {
      const retry = this.db.connection.prepare(
        "SELECT id FROM compute_targets_installation",
      ).get();
      if (retry) return String(retry.id);
      this.db.connection.prepare(
        "INSERT INTO compute_targets_installation(id) VALUES(?)",
      ).run(id);
      return id;
    });
  }

  list(): StoredComputeTarget[] {
    return this.db.connection.prepare(
      "SELECT * FROM compute_targets ORDER BY id",
    ).all().map(targetRecord);
  }

  get(id: string): StoredComputeTarget | undefined {
    const row = this.db.connection.prepare(
      "SELECT * FROM compute_targets WHERE id=?",
    ).get(key(id));
    return row && targetRecord(row);
  }

  upsert(
    input: StoredTargetUpsertInput,
    tx?: StoreWrite,
  ): StoredComputeTarget {
    return this.db.write((write) => {
      const id = key(input.id);
      const label = key(input.label);
      const provider = key(input.provider);
      const configJson = JSON.stringify(input.config);
      const capabilitiesJson = JSON.stringify(input.capabilities);
      const now = this.clock();
      const existing = this.get(id);
      const mode = checkTargetMode(input.mode ?? existing?.mode);
      if (!existing) {
        this.db.connection.prepare(
          `INSERT INTO compute_targets(
            id, label, provider, mode, config_json, capabilities_json,
            revision, created_at, updated_at
          ) VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        ).run(
          id,
          label,
          provider,
          mode,
          configJson,
          capabilitiesJson,
          now,
          now,
        );
        this.changed(undefined, write);
        return this.get(id)!;
      }
      const nextRevision = existing.revision + 1;
      this.db.connection.prepare(
        `UPDATE compute_targets
         SET label=?, provider=?, mode=?, config_json=?, capabilities_json=?,
             revision=?, updated_at=?
         WHERE id=?`,
      ).run(
        label,
        provider,
        mode,
        configJson,
        capabilitiesJson,
        nextRevision,
        now,
        id,
      );
      this.changed(undefined, write);
      return this.get(id)!;
    }, tx);
  }

  remove(id: string, tx?: StoreWrite): boolean {
    return this.db.write((write) => {
      const removed = this.db.connection.prepare(
        "DELETE FROM compute_targets WHERE id=?",
      ).run(key(id));
      if (removed.changes) this.changed(undefined, write);
      return removed.changes > 0;
    }, tx);
  }

  grants(): StoredTargetScopeGrant[] {
    return this.db.connection.prepare(
      "SELECT * FROM target_scope_grants ORDER BY scope_kind, scope_id, target_id",
    ).all().map(grantRecord);
  }

  grantsForScope(scope: StoredTargetScope): string[] {
    const kind = checkScopeKind(scope.kind);
    return this.db.connection.prepare(
      "SELECT target_id FROM target_scope_grants WHERE scope_kind=? AND scope_id=? ORDER BY target_id",
    ).all(kind, key(scope.id)).map((row) => String(row.target_id));
  }

  grantsForTarget(targetID: string): StoredTargetScopeGrant[] {
    return this.db.connection.prepare(
      "SELECT * FROM target_scope_grants WHERE target_id=? ORDER BY scope_kind, scope_id",
    ).all(key(targetID)).map(grantRecord);
  }

  isGranted(scope: StoredTargetScope, targetID: string): boolean {
    const kind = checkScopeKind(scope.kind);
    return this.db.connection.prepare(
      "SELECT 1 FROM target_scope_grants WHERE scope_kind=? AND scope_id=? AND target_id=?",
    ).get(kind, key(scope.id), key(targetID)) !== undefined;
  }

  grant(
    scope: StoredTargetScope,
    targetID: string,
    tx?: StoreWrite,
  ): boolean {
    return this.db.write((write) => {
      const kind = checkScopeKind(scope.kind);
      const result = this.db.connection.prepare(
        `INSERT INTO target_scope_grants(scope_kind, scope_id, target_id, granted_at)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(scope_kind, scope_id, target_id) DO NOTHING`,
      ).run(kind, key(scope.id), key(targetID), this.clock());
      if (result.changes) this.changed(undefined, write);
      return result.changes > 0;
    }, tx);
  }

  revoke(
    scope: StoredTargetScope,
    targetID: string,
    tx?: StoreWrite,
  ): boolean {
    return this.db.write((write) => {
      const kind = checkScopeKind(scope.kind);
      const result = this.db.connection.prepare(
        "DELETE FROM target_scope_grants WHERE scope_kind=? AND scope_id=? AND target_id=?",
      ).run(kind, key(scope.id), key(targetID));
      if (result.changes) this.changed(undefined, write);
      return result.changes > 0;
    }, tx);
  }

  revokeAllForScope(scope: StoredTargetScope, tx?: StoreWrite): number {
    return this.db.write((write) => {
      const kind = checkScopeKind(scope.kind);
      const result = this.db.connection.prepare(
        "DELETE FROM target_scope_grants WHERE scope_kind=? AND scope_id=?",
      ).run(kind, key(scope.id));
      if (result.changes) this.changed(undefined, write);
      return Number(result.changes);
    }, tx);
  }

  getFork(id: string): StoredTargetFork | undefined {
    const row = this.db.connection.prepare(
      "SELECT * FROM compute_target_instances WHERE id=?",
    ).get(key(id));
    return row && forkRecord(row);
  }

  countForksForPool(poolID: string): number {
    const row = this.db.connection.prepare(
      "SELECT COUNT(*) AS count FROM compute_target_instances WHERE pool_id=?",
    ).get(key(poolID));
    return Number(row?.count ?? 0);
  }

  listForks(filter?: ListForksFilter): StoredTargetFork[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.poolID !== undefined) {
      clauses.push("pool_id=?");
      params.push(key(filter.poolID));
    }
    if (filter?.ownerScope !== undefined) {
      clauses.push("owner_scope_kind=? AND owner_scope_id=?");
      params.push(
        checkScopeKind(filter.ownerScope.kind),
        key(filter.ownerScope.id),
      );
    }
    if (filter?.state !== undefined) {
      clauses.push("state=?");
      params.push(checkForkState(filter.state));
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db.connection.prepare(
      `SELECT * FROM compute_target_instances ${where} ORDER BY created_at, id`,
    ).all(...params).map(forkRecord);
  }

  listExpiredForks(now: number): StoredTargetFork[] {
    return this.db.connection.prepare(
      `SELECT * FROM compute_target_instances
       WHERE ttl_expires_at <= ? AND state IN ('ready', 'failed')
       ORDER BY ttl_expires_at, id`,
    ).all(now).map(forkRecord);
  }

  listStuckCreating(cutoff: number): StoredTargetFork[] {
    return this.db.connection.prepare(
      `SELECT * FROM compute_target_instances
       WHERE state = 'creating' AND created_at <= ?
       ORDER BY created_at, id`,
    ).all(cutoff).map(forkRecord);
  }

  listDestroyingForks(): StoredTargetFork[] {
    return this.db.connection.prepare(
      `SELECT * FROM compute_target_instances
       WHERE state = 'destroying'
       ORDER BY updated_at, id`,
    ).all().map(forkRecord);
  }

  listFailedForks(): StoredTargetFork[] {
    return this.db.connection.prepare(
      `SELECT * FROM compute_target_instances
       WHERE state = 'failed'
       ORDER BY updated_at, id`,
    ).all().map(forkRecord);
  }

  /** Atomically verify pool/scope quotas and insert a pre-create `creating` intent row. */
  reserveForkIntent(
    input: ReserveForkIntentInput,
    tx?: StoreWrite,
  ): ReserveForkIntentResult {
    return this.db.write((write) => {
      const id = key(input.id);
      const poolID = key(input.poolID);
      const provider = key(input.provider);
      const scopeKind = checkScopeKind(input.ownerScope.kind);
      const scopeID = key(input.ownerScope.id);
      const label = key(input.label);

      const pool = this.get(poolID);
      if (!pool) return { ok: false, reason: "pool_missing" };
      if (pool.mode !== "pool") return { ok: false, reason: "not_a_pool" };

      const poolCount = Number(
        this.db.connection.prepare(
          "SELECT COUNT(*) AS count FROM compute_target_instances WHERE pool_id=?",
        ).get(poolID)?.count ?? 0,
      );
      if (poolCount >= input.maxPoolInstances) {
        return { ok: false, reason: "pool_limit" };
      }

      const scopeCount = Number(
        this.db.connection.prepare(
          `SELECT COUNT(*) AS count FROM compute_target_instances
           WHERE pool_id=? AND owner_scope_kind=? AND owner_scope_id=?`,
        ).get(poolID, scopeKind, scopeID)?.count ?? 0,
      );
      if (scopeCount >= input.maxScopeInstances) {
        return { ok: false, reason: "scope_limit" };
      }

      const now = this.clock();
      this.db.connection.prepare(
        `INSERT INTO compute_target_instances(
          id, pool_id, provider, external_ref, state,
          owner_scope_kind, owner_scope_id, label,
          config_json, destroy_meta_json, ttl_expires_at,
          created_at, updated_at
        ) VALUES(?, ?, ?, NULL, 'creating', ?, ?, ?, '{}', ?, ?, ?, ?)`,
      ).run(
        id,
        poolID,
        provider,
        scopeKind,
        scopeID,
        label,
        JSON.stringify(input.initialDestroyMeta ?? {}),
        input.ttlExpiresAt,
        now,
        now,
      );
      this.changed(undefined, write);
      return { ok: true, fork: this.getFork(id)! };
    }, tx);
  }

  checkpointForkResources(
    id: string,
    externalRef: string,
    destroyMeta: Readonly<Record<string, unknown>>,
  ): boolean {
    return this.db.write((write) => {
      const result = this.db.connection.prepare(
        `UPDATE compute_target_instances
         SET external_ref=?, destroy_meta_json=?, updated_at=?
         WHERE id=? AND state='creating'`,
      ).run(
        key(externalRef),
        JSON.stringify(destroyMeta),
        this.clock(),
        key(id),
      );
      if (!result.changes) return false;
      this.changed(undefined, write);
      return true;
    });
  }

  markForkReady(
    id: string,
    externalRef: string,
    config: Readonly<Record<string, unknown>>,
    destroyMeta: Readonly<Record<string, unknown>>,
    tx?: StoreWrite,
  ): StoredTargetFork | undefined {
    return this.db.write((write) => {
      const forkID = key(id);
      const ref = key(externalRef);
      const now = this.clock();
      const result = this.db.connection.prepare(
        `UPDATE compute_target_instances
         SET state='ready', external_ref=?, config_json=?, destroy_meta_json=?, updated_at=?
         WHERE id=? AND state='creating'`,
      ).run(
        ref,
        JSON.stringify(config),
        JSON.stringify(destroyMeta),
        now,
        forkID,
      );
      if (!result.changes) return undefined;
      this.changed(undefined, write);
      return this.getFork(forkID);
    }, tx);
  }

  markForkFailed(
    id: string,
    details?: {
      readonly externalRef?: string;
      readonly destroyMeta?: Readonly<Record<string, unknown>>;
    },
    tx?: StoreWrite,
  ): StoredTargetFork | undefined {
    return this.db.write((write) => {
      const forkID = key(id);
      const now = this.clock();
      let result;
      if (
        details?.externalRef !== undefined || details?.destroyMeta !== undefined
      ) {
        const current = this.getFork(forkID);
        if (!current) return undefined;
        const nextRef = details.externalRef !== undefined
          ? key(details.externalRef)
          : (current.externalRef ?? null);
        const nextMeta = details.destroyMeta !== undefined
          ? JSON.stringify(details.destroyMeta)
          : JSON.stringify(current.destroyMeta);
        result = this.db.connection.prepare(
          `UPDATE compute_target_instances
           SET state='failed', external_ref=?, destroy_meta_json=?, updated_at=?
           WHERE id=?`,
        ).run(nextRef, nextMeta, now, forkID);
      } else {
        result = this.db.connection.prepare(
          `UPDATE compute_target_instances
           SET state='failed', updated_at=?
           WHERE id=?`,
        ).run(now, forkID);
      }
      if (!result.changes) return undefined;
      this.changed(undefined, write);
      return this.getFork(forkID);
    }, tx);
  }

  /** Atomic single-flight claim transitioning a fork to `destroying`. */
  compareAndSetDestroying(
    id: string,
    options?: { readonly allowRetryDestroying?: boolean },
    tx?: StoreWrite,
  ): StoredTargetFork | undefined {
    return this.db.write((write) => {
      const forkID = key(id);
      const now = this.clock();
      const sql = options?.allowRetryDestroying
        ? `UPDATE compute_target_instances
           SET state='destroying', updated_at=?
           WHERE id=? AND state IN ('creating', 'ready', 'failed', 'destroying')`
        : `UPDATE compute_target_instances
           SET state='destroying', updated_at=?
           WHERE id=? AND state IN ('creating', 'ready', 'failed')`;
      const result = this.db.connection.prepare(sql).run(now, forkID);
      if (!result.changes) return undefined;
      this.changed(undefined, write);
      return this.getFork(forkID);
    }, tx);
  }

  /** Extend a fork's idle TTL forward without ever shortening it. */
  renewForkTtl(
    id: string,
    nextExpiresAt: number,
    tx?: StoreWrite,
  ): boolean {
    if (!Number.isFinite(nextExpiresAt)) return false;
    const rounded = Math.round(nextExpiresAt);
    return this.db.write((write) => {
      const result = this.db.connection.prepare(
        `UPDATE compute_target_instances
         SET ttl_expires_at = MAX(ttl_expires_at, ?), updated_at = ?
         WHERE id = ? AND state IN ('creating', 'ready') AND ttl_expires_at < ?`,
      ).run(rounded, this.clock(), key(id), rounded);
      if (!result.changes) return false;
      this.changed(undefined, write);
      return true;
    }, tx);
  }

  /** Delete a fork record ONLY after verified provider destruction. */
  deleteForkRecord(id: string, tx?: StoreWrite): boolean {
    return this.db.write((write) => {
      const result = this.db.connection.prepare(
        "DELETE FROM compute_target_instances WHERE id=?",
      ).run(key(id));
      if (result.changes) this.changed(undefined, write);
      return result.changes > 0;
    }, tx);
  }
}
