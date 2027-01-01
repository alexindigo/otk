// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key, MetadataChanges } from "./metadata.ts";

export const imageRootGrantsMigrations: FeatureMigrations = {
  feature: "image-roots",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/image-roots/001.sql", import.meta.url),
  }],
};

export type ImageRootGrantScope = "session" | "project" | "program" | "all";

export interface ImageRootGrantRecord {
  readonly scope: ImageRootGrantScope;
  readonly scopeID: string;
  readonly path: string;
  readonly grantedAt: number;
}

export interface ImageRootGrantChange {
  readonly scope: ImageRootGrantScope;
  readonly scopeID: string;
  readonly path: string;
}

export const ALL_IMAGE_ROOTS_SCOPE_ID = "*";

function checkScopeKind(kind: string): ImageRootGrantScope {
  if (
    kind === "session" ||
    kind === "project" ||
    kind === "program" ||
    kind === "all"
  ) {
    return kind;
  }
  throw new Error(`Invalid image root grant scope: ${kind}`);
}

function scopeKey(scope: ImageRootGrantScope, scopeID: string): string {
  return scope === "all" ? ALL_IMAGE_ROOTS_SCOPE_ID : key(scopeID);
}

/** Durable scoped grants for user-allowed local image/file folders. */
export class ImageRootGrantsStore
  extends MetadataChanges<ImageRootGrantChange> {
  constructor(readonly db: OtkDb, readonly clock = Date.now) {
    super(db);
  }

  protected override changeKey(change: ImageRootGrantChange): string {
    return JSON.stringify([change.scope, change.scopeID, change.path]);
  }

  grant(
    scope: ImageRootGrantScope,
    scopeID: string,
    path: string,
    tx?: StoreWrite,
  ): boolean {
    return this.db.write((write) => {
      const kind = checkScopeKind(scope);
      const id = scopeKey(kind, scopeID);
      const folder = key(path);
      const result = this.db.connection.prepare(
        `INSERT INTO image_root_grants(scope_kind, scope_id, path, granted_at)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(scope_kind, scope_id, path) DO NOTHING`,
      ).run(kind, id, folder, this.clock());
      if (result.changes > 0) {
        this.changed({ scope: kind, scopeID: id, path: folder }, write);
        return true;
      }
      return false;
    }, tx);
  }

  revoke(
    scope: ImageRootGrantScope,
    scopeID: string,
    path: string,
    tx?: StoreWrite,
  ): boolean {
    return this.db.write((write) => {
      const kind = checkScopeKind(scope);
      const id = scopeKey(kind, scopeID);
      const folder = key(path);
      const result = this.db.connection.prepare(
        "DELETE FROM image_root_grants WHERE scope_kind=? AND scope_id=? AND path=?",
      ).run(kind, id, folder);
      if (result.changes > 0) {
        this.changed({ scope: kind, scopeID: id, path: folder }, write);
        return true;
      }
      return false;
    }, tx);
  }

  revokeAllForScope(
    scope: ImageRootGrantScope,
    scopeID: string,
    tx?: StoreWrite,
  ): number {
    return this.db.write((write) => {
      const kind = checkScopeKind(scope);
      const id = scopeKey(kind, scopeID);
      const paths = this.db.connection.prepare(
        "SELECT path FROM image_root_grants WHERE scope_kind=? AND scope_id=? ORDER BY path",
      ).all(kind, id).map((row) => String(row.path));
      if (!paths.length) return 0;
      const result = this.db.connection.prepare(
        "DELETE FROM image_root_grants WHERE scope_kind=? AND scope_id=?",
      ).run(kind, id);
      for (const path of paths) {
        this.changed({ scope: kind, scopeID: id, path }, write);
      }
      return Number(result.changes);
    }, tx);
  }

  list(): ImageRootGrantRecord[] {
    return this.db.connection.prepare(
      `SELECT scope_kind, scope_id, path, granted_at
       FROM image_root_grants
       ORDER BY scope_kind, scope_id, path`,
    ).all().map((row) => ({
      scope: checkScopeKind(String(row.scope_kind)),
      scopeID: String(row.scope_id),
      path: String(row.path),
      grantedAt: Number(row.granted_at),
    }));
  }

  rootsFor(query: {
    sessionID?: string;
    projectRoot?: string;
    programID?: string;
  }): string[] {
    const clauses = ["(scope_kind = 'all' AND scope_id = ?)"];
    const params: string[] = [ALL_IMAGE_ROOTS_SCOPE_ID];
    if (query.sessionID) {
      clauses.push("(scope_kind = 'session' AND scope_id = ?)");
      params.push(query.sessionID);
    }
    if (query.projectRoot) {
      clauses.push("(scope_kind = 'project' AND scope_id = ?)");
      params.push(query.projectRoot);
    }
    if (query.programID) {
      clauses.push("(scope_kind = 'program' AND scope_id = ?)");
      params.push(query.programID);
    }
    return this.db.connection.prepare(
      `SELECT DISTINCT path
       FROM image_root_grants
       WHERE ${clauses.join(" OR ")}
       ORDER BY path`,
    ).all(...params).map((row) => String(row.path));
  }
}
