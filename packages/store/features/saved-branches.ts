// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";

export const savedBranchesMigrations: FeatureMigrations = {
  feature: "saved-branches",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/saved-branches/001.sql", import.meta.url),
  }],
};

export type BranchScope = { principal: string; profile: string };
export type BranchSummary = {
  id: string;
  session: string;
  boundary: string;
  created: number;
  records: number;
  bytes: number;
  pending: boolean;
  committedAt?: number;
};
type BranchCreate = Omit<BranchSummary, "records" | "bytes"> & {
  witness: string;
  legacy?: { key: string; digest: string };
};
type BranchRow = {
  id: string;
  session: string;
  boundary: string;
  created: number;
  records: number;
  bytes: number;
  pending: number;
  committed_at: number | null;
  kind: number;
  witness: string;
};
const fields =
  "id, session, boundary, created, records, bytes, pending, committed_at, kind, witness";
const key = "principal=? AND profile=? AND id=?";
const args = (scope: BranchScope, id: string) =>
  [scope.principal, scope.profile, id] as const;
const manifest = (
  { id, session, boundary, created, records, bytes, pending, committed_at }:
    BranchRow,
): BranchSummary => ({
  id,
  session,
  boundary,
  created,
  records,
  bytes,
  pending: pending === 1,
  ...(committed_at == null ? {} : { committedAt: committed_at }),
});

/** Owns durable manifests and bounded, unreachable-until-published record chunks. */
export class SavedBranches {
  readonly #listeners = new Set<(scope: BranchScope, id: string) => void>();
  constructor(readonly db: OtkDb) {}

  listen(listener: (scope: BranchScope, id: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #publish(scope: BranchScope, id: string, tx: StoreWrite) {
    for (const listener of this.#listeners) {
      this.db.afterCommit(tx, () => listener({ ...scope }, id));
    }
  }

  #row(scope: BranchScope, id: string): BranchRow | undefined {
    return this.db.connection.prepare(
      `SELECT ${fields} FROM saved_branches WHERE ${key}`,
    ).get(...args(scope, id)) as BranchRow | undefined;
  }

  #staging(scope: BranchScope, id: string): BranchRow {
    const row = this.#row(scope, id);
    if (row?.kind !== 0) {
      throw new Error("Provisional saved branch no longer exists");
    }
    return row;
  }

  list(
    scope: BranchScope,
    session: string,
    limit: number,
    after?: Pick<BranchSummary, "created" | "id">,
  ): BranchSummary[] {
    return (this.db.connection.prepare(`SELECT ${fields} FROM saved_branches
      WHERE principal=? AND profile=? AND session=? AND kind=1 AND (? IS NULL OR (created,id)<(?,?))
      ORDER BY created DESC,id DESC LIMIT ?`).all(
      scope.principal,
      scope.profile,
      session,
      after?.created ?? null,
      after?.created ?? null,
      after?.id ?? null,
      limit,
    ) as BranchRow[]).map(manifest);
  }

  get(scope: BranchScope, id: string): BranchSummary | undefined {
    const row = this.#row(scope, id);
    if (row?.kind === 1) return manifest(row);
  }

  witness(scope: BranchScope, id: string): string | undefined {
    const row = this.#row(scope, id);
    if (row?.kind === 1) return row.witness;
  }

  provisional(
    scope: BranchScope,
    id: string,
  ): (BranchSummary & { witness: string }) | undefined {
    const row = this.#row(scope, id);
    if (row?.kind === 0) return { ...manifest(row), witness: row.witness };
  }

  sameChunk(
    scope: BranchScope,
    id: string,
    ordinal: number,
    offset: number,
    data: Uint8Array,
  ): boolean {
    if (this.#row(scope, id)?.kind !== 0) return false;
    const row = this.db.connection.prepare(
      `SELECT payload FROM saved_branch_chunks WHERE ${key} AND ordinal=? AND offset=?`,
    ).get(...args(scope, id), ordinal, offset);
    const existing = row?.payload;
    return existing instanceof Uint8Array && existing.length === data.length &&
      existing.every((byte, i) => byte === data[i]);
  }

  legacy(
    scope: BranchScope,
    legacyKey: string,
    digest: string,
  ): { id: string; state: "staging" | "published" | "retired" } | undefined {
    const row = this.db.connection.prepare(
      "SELECT id,kind FROM saved_branches WHERE principal=? AND profile=? AND legacy_key=? AND legacy_digest=?",
    )
      .get(scope.principal, scope.profile, legacyKey, digest);
    if (row) {
      return {
        id: String(row.id),
        state: row.kind === 0
          ? "staging"
          : row.kind === 1
          ? "published"
          : "retired",
      };
    }
  }

  begin(scope: BranchScope, branch: BranchCreate, tx?: StoreWrite): void {
    this.db.write(() =>
      this.db.connection.prepare(`INSERT INTO saved_branches
      (principal, profile, id, session, boundary, created, kind, legacy_key, legacy_digest, witness, pending, committed_at)
      VALUES(?,?,?,?,?,?,0,?,?,?,?,?)`).run(
        ...args(scope, branch.id),
        branch.session,
        branch.boundary,
        branch.created,
        branch.legacy?.key ?? null,
        branch.legacy?.digest ?? null,
        branch.witness,
        +branch.pending,
        branch.committedAt ?? null,
      ), tx);
  }

  append(
    scope: BranchScope,
    id: string,
    ordinal: number,
    type: string,
    offset: number,
    payload: Uint8Array,
    last: boolean,
    tx?: StoreWrite,
    edit?: string,
  ): void {
    this.db.write(() => {
      const row = this.#row(scope, id);
      if (
        !row || (edit ? row.kind !== 1 || type !== "draft" : row.kind !== 0)
      ) throw new Error("Saved branch is not writable");
      if (row.records !== ordinal) {
        throw new Error("Saved branch record out of order");
      }
      const bind = [...args(scope, id), ordinal];
      if (!offset) {
        this.db.connection.prepare(
          `INSERT INTO saved_branch_records VALUES(?,?,?,?,?,0,0,?)`,
        ).run(...bind, type, edit ?? null);
      }
      const done = this.db.connection.prepare(
        `UPDATE saved_branch_records SET bytes=bytes+?, complete=?
        WHERE ${key} AND ordinal=? AND type=? AND bytes=? AND complete=0 AND edit IS ?`,
      ).run(payload.byteLength, +last, ...bind, type, offset, edit ?? null);
      if (done.changes !== 1) {
        throw new Error("Saved branch chunk out of order");
      }
      this.db.connection.prepare(
        "INSERT INTO saved_branch_chunks VALUES(?,?,?,?,?,?)",
      ).run(...bind, offset, payload);
      if (edit && !last) return;
      this.db.connection.prepare(
        `UPDATE saved_branches SET records=records+?, bytes=bytes+? WHERE ${key}`,
      ).run(
        +last,
        edit ? offset + payload.byteLength : payload.byteLength,
        ...args(scope, id),
      );
    }, tx);
  }

  finalize(
    scope: BranchScope,
    id: string,
    count: number,
    tx?: StoreWrite,
  ): BranchSummary {
    return this.db.write((tx) => {
      const row = this.#staging(scope, id);
      const trailing = this.db.connection.prepare(
        `SELECT 1 FROM saved_branch_records WHERE ${key} AND ordinal=?`,
      ).get(...args(scope, id), count);
      if (row.records !== count || count < 1 || trailing) {
        throw new Error("Incomplete saved branch");
      }
      this.db.connection.prepare(
        `UPDATE saved_branches SET kind=1 WHERE ${key}`,
      ).run(...args(scope, id));
      this.#publish(scope, id, tx);
      return manifest(row);
    }, tx);
  }

  chunk(
    scope: BranchScope,
    id: string,
    ordinal: number,
    offset: number,
    provisional = false,
  ): { type: string; payload: Uint8Array; last: boolean } | undefined {
    const branch = this.#row(scope, id);
    if (
      !branch || branch.kind !== (provisional ? 0 : 1) ||
      branch.records <= ordinal
    ) {
      return;
    }
    const row = this.db.connection.prepare(
      `SELECT payload,type,offset+length(payload)=bytes AS last
      FROM saved_branch_chunks JOIN saved_branch_records USING(principal,profile,id,ordinal)
      WHERE ${key} AND ordinal=? AND offset=?`,
    ).get(...args(scope, id), ordinal, offset);
    if (row) {
      return {
        type: String(row.type),
        payload: row.payload as Uint8Array,
        last: Boolean(row.last),
      };
    }
  }

  settle(
    scope: BranchScope,
    id: string,
    committedAt: number | undefined,
    tx?: StoreWrite,
  ): void {
    this.db.write((tx) => {
      const result = this.db.connection.prepare(
        `UPDATE saved_branches SET pending=0, committed_at=coalesce(committed_at, ?) WHERE ${key} AND kind=1`,
      ).run(committedAt ?? null, ...args(scope, id));
      if (result.changes) this.#publish(scope, id, tx);
    }, tx);
  }

  retire(
    scope: BranchScope,
    id: string,
    published: boolean,
    tx?: StoreWrite,
  ): boolean {
    return this.db.write((tx) => {
      const result = this.db.connection.prepare(
        `UPDATE saved_branches SET kind=2 WHERE ${key} AND kind=?`,
      ).run(...args(scope, id), +published);
      if (published && result.changes) this.#publish(scope, id, tx);
      return result.changes !== 0;
    }, tx);
  }

  reclaim(scope: BranchScope, id: string): boolean {
    return this.db.write(() => {
      if (this.#row(scope, id)?.kind !== 2) return false;
      const chunks = this.db.connection.prepare(
        `DELETE FROM saved_branch_chunks WHERE ${key} AND (ordinal,offset) IN
        (SELECT ordinal,offset FROM saved_branch_chunks WHERE ${key} ORDER BY ordinal,offset LIMIT 32)`,
      ).run(...args(scope, id), ...args(scope, id));
      if (chunks.changes) return true;
      const records = this.db.connection.prepare(
        `DELETE FROM saved_branch_records WHERE ${key} AND ordinal IN
        (SELECT ordinal FROM saved_branch_records WHERE ${key} ORDER BY ordinal LIMIT 32)`,
      ).run(...args(scope, id), ...args(scope, id));
      return records.changes !== 0;
    });
  }
}
