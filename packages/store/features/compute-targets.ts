// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key, MetadataChanges } from "./metadata.ts";

export const computeTargetsMigrations: FeatureMigrations = {
  feature: "compute-targets",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/compute-targets/001.sql", import.meta.url),
  }],
};

export type StoredTargetScopeKind = "program" | "project" | "other";

export interface StoredTargetScope {
  readonly kind: StoredTargetScopeKind;
  readonly id: string;
}

export interface StoredComputeTarget {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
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
  readonly config: Readonly<Record<string, unknown>>;
  readonly capabilities: Readonly<Record<string, unknown>>;
}

export interface StoredTargetScopeGrant {
  readonly scope: StoredTargetScope;
  readonly targetID: string;
  readonly grantedAt: number;
}

function targetRecord(row: Record<string, unknown>): StoredComputeTarget {
  return {
    id: String(row.id),
    label: String(row.label),
    provider: String(row.provider),
    config: JSON.parse(String(row.config_json)) as Record<string, unknown>,
    capabilities: JSON.parse(String(row.capabilities_json)) as Record<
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

function checkScopeKind(kind: string): StoredTargetScopeKind {
  if (kind === "program" || kind === "project" || kind === "other") return kind;
  throw new TypeError(`Invalid compute target scope kind: ${kind}`);
}

/** Durable registry of compute targets and container scope grants. */
export class ComputeTargetsStore extends MetadataChanges {
  constructor(readonly db: OtkDb, readonly clock = Date.now) {
    super(db);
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
      if (!existing) {
        this.db.connection.prepare(
          `INSERT INTO compute_targets(
            id, label, provider, config_json, capabilities_json,
            revision, created_at, updated_at
          ) VALUES(?, ?, ?, ?, ?, 1, ?, ?)`,
        ).run(
          id,
          label,
          provider,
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
         SET label=?, provider=?, config_json=?, capabilities_json=?,
             revision=?, updated_at=?
         WHERE id=?`,
      ).run(
        label,
        provider,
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
}
