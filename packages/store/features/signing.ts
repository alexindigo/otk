// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key, MetadataChanges } from "./metadata.ts";

export const signingMigrations: FeatureMigrations = {
  feature: "signing",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/signing/001.sql", import.meta.url),
  }, {
    version: 2,
    sql: new URL("./migrations/signing/002.sql", import.meta.url),
  }, {
    version: 3,
    sql: new URL("./migrations/signing/003.sql", import.meta.url),
  }, {
    version: 4,
    sql: new URL("./migrations/signing/004.sql", import.meta.url),
  }],
};

export interface SigningPeerRecord {
  id: string;
  address: string | null;
  label: string;
  lastSeen: number | null;
}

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

export interface SigningSshHostRecord {
  alias: string;
  hostname: string;
  user: string;
  port: number;
  fingerprint: string;
}

type Scope = { kind: "project" | "program" | "default"; id: string };
type KeyRef = { holderID: string; fingerprint: string };
type Selection = KeyRef & { allowed?: readonly KeyRef[] };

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

function peerRecord(row: Record<string, unknown>): SigningPeerRecord {
  return {
    id: String(row.id),
    address: row.address === null ? null : String(row.address),
    label: String(row.label),
    lastSeen: row.last_seen === null ? null : Number(row.last_seen),
  };
}

function sshHostRecord(row: Record<string, unknown>): SigningSshHostRecord {
  return {
    alias: String(row.alias),
    hostname: String(row.hostname),
    user: String(row.username),
    port: Number(row.port),
    fingerprint: String(row.fingerprint),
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

  acceptsPeers(): boolean {
    return this.db.connection.prepare(
      "SELECT accept_peers FROM signing_installation",
    ).get()?.accept_peers === 1;
  }

  setAcceptsPeers(accept: boolean, tx?: StoreWrite): void {
    this.db.write((write) => {
      const flag = Number(accept);
      const updated = this.db.connection.prepare(
        "UPDATE signing_installation SET accept_peers=? WHERE accept_peers IS NOT ?",
      ).run(flag, flag);
      if (updated.changes) this.changed(undefined, write);
    }, tx);
  }

  peers(): SigningPeerRecord[] {
    return this.db.connection.prepare(
      "SELECT * FROM signing_peers ORDER BY id",
    ).all().map(peerRecord);
  }

  addPeer(address: string, tx?: StoreWrite): void {
    this.db.write((write) => {
      // Until hello arrives, a host:port cannot collide with an installation UUID.
      const added = this.db.connection.prepare(
        "INSERT INTO signing_peers(id,address,label) VALUES(?,?,?) ON CONFLICT(address) DO NOTHING",
      ).run(key(address), address, address);
      if (added.changes) this.changed(undefined, write);
    }, tx);
  }

  seePeer(id: string, label: string, address: string | undefined): boolean {
    return this.db.write((write) => {
      if (address) {
        const enrolled = this.db.connection.prepare(
          "SELECT id FROM signing_peers WHERE address=?",
        ).get(key(address));
        if (!enrolled || (enrolled.id !== address && enrolled.id !== id)) {
          return false;
        }
        const other = this.db.connection.prepare(
          "SELECT address FROM signing_peers WHERE id=?",
        ).get(key(id))?.address;
        if (typeof other === "string" && other !== address) return false;
        this.db.connection.prepare(
          "DELETE FROM signing_peers WHERE id=address AND address=?",
        ).run(address);
      }
      const now = this.clock();
      this.db.connection.prepare(
        `INSERT INTO signing_peers(id,address,label,last_seen) VALUES(?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET address=coalesce(excluded.address,address),
            label=excluded.label,last_seen=excluded.last_seen`,
      ).run(key(id), address ?? null, key(label), now);
      this.changed(undefined, write);
      return true;
    });
  }

  removePeer(id: string, tx?: StoreWrite): void {
    this.db.write((write) => {
      const removed = this.db.connection.prepare(
        "DELETE FROM signing_peers WHERE id=?",
      ).run(key(id));
      if (removed.changes) this.changed(undefined, write);
    }, tx);
  }

  sshHosts(): SigningSshHostRecord[] {
    return this.db.connection.prepare(
      "SELECT * FROM signing_ssh_hosts ORDER BY alias",
    ).all().map(sshHostRecord);
  }

  sshHost(alias: string): SigningSshHostRecord | undefined {
    const row = this.db.connection.prepare(
      "SELECT * FROM signing_ssh_hosts WHERE alias=?",
    ).get(alias);
    return row && sshHostRecord(row);
  }

  upsertSshHost(host: SigningSshHostRecord, tx?: StoreWrite): void {
    this.db.write((write) => {
      const result = this.db.connection.prepare(
        `INSERT INTO signing_ssh_hosts(alias,hostname,username,port,fingerprint,updated) VALUES(?,?,?,?,?,?)
         ON CONFLICT(alias) DO UPDATE SET hostname=excluded.hostname,username=excluded.username,
           port=excluded.port,fingerprint=excluded.fingerprint,updated=excluded.updated
         WHERE hostname IS NOT excluded.hostname OR username IS NOT excluded.username
           OR port IS NOT excluded.port OR fingerprint IS NOT excluded.fingerprint`,
      ).run(
        host.alias,
        host.hostname,
        host.user,
        host.port,
        host.fingerprint,
        this.clock(),
      );
      if (result.changes) this.changed(undefined, write);
    }, tx);
  }

  removeSshHost(alias: string, tx?: StoreWrite): void {
    this.db.write((write) => {
      const removed = this.db.connection.prepare(
        "DELETE FROM signing_ssh_hosts WHERE alias=?",
      ).run(alias);
      if (removed.changes) this.changed(undefined, write);
    }, tx);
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

  policy(scope: Scope): Selection | undefined {
    const row = this.db.connection.prepare(
      "SELECT holder_id,fingerprint,allowed FROM signing_policy WHERE scope_kind=? AND scope_id=?",
    ).get(scope.kind, scopeID(scope));
    return row &&
      {
        holderID: String(row.holder_id),
        fingerprint: String(row.fingerprint),
        ...(typeof row.allowed === "string"
          ? { allowed: parseJson(row.allowed) }
          : {}),
      };
  }

  setPolicy(
    scope: Scope,
    choice: Selection | undefined,
    tx?: StoreWrite,
  ): void {
    this.db.write((write) => {
      const id = scopeID(scope);
      const result = choice
        ? this.db.connection.prepare(
          `INSERT INTO signing_policy(scope_kind,scope_id,holder_id,fingerprint,allowed,updated) VALUES(?,?,?,?,?,?)
           ON CONFLICT(scope_kind,scope_id) DO UPDATE SET holder_id=excluded.holder_id,
            fingerprint=excluded.fingerprint,allowed=excluded.allowed,updated=excluded.updated
            WHERE holder_id IS NOT excluded.holder_id OR fingerprint IS NOT excluded.fingerprint OR allowed IS NOT excluded.allowed`,
        ).run(
          scope.kind,
          id,
          key(choice.holderID),
          key(choice.fingerprint),
          choice.allowed ? JSON.stringify(choice.allowed) : null,
          this.clock(),
        )
        : this.db.connection.prepare(
          "DELETE FROM signing_policy WHERE scope_kind=? AND scope_id=?",
        ).run(scope.kind, id);
      if (result.changes) this.changed(undefined, write);
    }, tx);
  }
}
