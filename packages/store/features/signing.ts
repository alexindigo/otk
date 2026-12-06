// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key, MetadataChanges } from "./metadata.ts";

export const signingMigrations: FeatureMigrations = {
  feature: "signing",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/signing/001.sql", import.meta.url),
  }],
};

export interface SigningSourceRecord {
  id: string;
  kind: "agent-socket";
  path: string;
  label: string;
}

export interface SigningKeyRecord {
  fingerprint: string;
  publicKey: Uint8Array;
  label: string;
  sourceID: string;
  volunteered: boolean;
}

type Scope = { kind: "project" | "program" | "default"; id: string };
type KeyRef = { holderID: string; fingerprint: string };

function scopeID(scope: Scope): string {
  return scope.kind === "default" && scope.id === "" ? "" : key(scope.id);
}

function sourceRecord(row: Record<string, unknown>): SigningSourceRecord {
  return {
    id: String(row.id),
    kind: "agent-socket",
    path: String(row.path),
    label: String(row.label),
  };
}

function keyRecord(row: Record<string, unknown>): SigningKeyRecord {
  return {
    fingerprint: String(row.fingerprint),
    publicKey: row.public_key as Uint8Array,
    label: String(row.label),
    sourceID: String(row.source_id),
    volunteered: row.volunteered === 1,
  };
}

/** Durable local key custody and choices; never stores sign requests or signatures. */
export class SigningStore extends MetadataChanges {
  constructor(readonly db: OtkDb, readonly clock = Date.now) {
    super(db);
  }

  installation(): string {
    const current = this.db.connection.prepare(
      "SELECT id FROM signing_installation",
    ).get();
    if (current) return String(current.id);
    const id = crypto.randomUUID();
    return this.db.write(() => {
      this.db.connection.prepare(
        "INSERT INTO signing_installation(id) VALUES(?)",
      ).run(id);
      return id;
    });
  }

  sources(): SigningSourceRecord[] {
    return this.db.connection.prepare(
      "SELECT * FROM signing_sources ORDER BY id",
    ).all().map(sourceRecord);
  }

  putSource(source: SigningSourceRecord, tx?: StoreWrite): void {
    this.db.write((write) => {
      const result = this.db.connection.prepare(
        `INSERT INTO signing_sources(id,kind,path,label) VALUES(?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET path=excluded.path,label=excluded.label
         WHERE path IS NOT excluded.path OR label IS NOT excluded.label`,
      ).run(key(source.id), source.kind, key(source.path), key(source.label));
      if (result.changes) this.changed(undefined, write);
    }, tx);
  }

  keys(): SigningKeyRecord[] {
    return this.db.connection.prepare(
      "SELECT * FROM signing_keys ORDER BY fingerprint",
    ).all().map(keyRecord);
  }

  key(fingerprint: string): SigningKeyRecord | undefined {
    const row = this.db.connection.prepare(
      "SELECT * FROM signing_keys WHERE fingerprint=?",
    ).get(key(fingerprint));
    return row && keyRecord(row);
  }

  setVolunteer(
    record: Omit<SigningKeyRecord, "volunteered">,
    volunteered: boolean,
    tx?: StoreWrite,
  ): void {
    this.db.write((write) => {
      const result = this.db.connection.prepare(
        `INSERT INTO signing_keys(fingerprint,public_key,label,source_id,volunteered,updated) VALUES(?,?,?,?,?,?)
         ON CONFLICT(fingerprint) DO UPDATE SET public_key=excluded.public_key,label=excluded.label,
         source_id=excluded.source_id,volunteered=excluded.volunteered,updated=excluded.updated
         WHERE public_key IS NOT excluded.public_key OR label IS NOT excluded.label
         OR source_id IS NOT excluded.source_id OR volunteered IS NOT excluded.volunteered`,
      ).run(
        key(record.fingerprint),
        record.publicKey,
        key(record.label),
        key(record.sourceID),
        Number(volunteered),
        this.clock(),
      );
      if (result.changes) this.changed(undefined, write);
    }, tx);
  }

  policy(scope: Scope): KeyRef | undefined {
    const row = this.db.connection.prepare(
      "SELECT holder_id,fingerprint FROM signing_policy WHERE scope_kind=? AND scope_id=?",
    ).get(scope.kind, scopeID(scope));
    return row &&
      { holderID: String(row.holder_id), fingerprint: String(row.fingerprint) };
  }

  setPolicy(scope: Scope, choice: KeyRef | undefined, tx?: StoreWrite): void {
    this.db.write((write) => {
      const id = scopeID(scope);
      const result = choice
        ? this.db.connection.prepare(
          `INSERT INTO signing_policy(scope_kind,scope_id,holder_id,fingerprint,updated) VALUES(?,?,?,?,?)
           ON CONFLICT(scope_kind,scope_id) DO UPDATE SET holder_id=excluded.holder_id,
           fingerprint=excluded.fingerprint,updated=excluded.updated
           WHERE holder_id IS NOT excluded.holder_id OR fingerprint IS NOT excluded.fingerprint`,
        ).run(
          scope.kind,
          id,
          key(choice.holderID),
          key(choice.fingerprint),
          this.clock(),
        )
        : this.db.connection.prepare(
          "DELETE FROM signing_policy WHERE scope_kind=? AND scope_id=?",
        ).run(scope.kind, id);
      if (result.changes) this.changed(undefined, write);
    }, tx);
  }
}
