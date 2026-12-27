// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key } from "./metadata.ts";

export const containerDrainsMigrations: FeatureMigrations = {
  feature: "container-drains",
  migrations: [
    {
      version: 1,
      sql: new URL("./migrations/container-drains/001.sql", import.meta.url),
    },
    {
      version: 2,
      sql: new URL("./migrations/container-drains/002.sql", import.meta.url),
    },
  ],
};

export type ContainerDrainScopeKind = "program" | "project" | "other";

export type ContainerDrainState =
  | "starting"
  | "active"
  | "completed"
  | "cancelled"
  | "failed";

export type ContainerDrainSessionState =
  | "pending"
  | "imported"
  | "transferred"
  | "blocked"
  | "failed";

export interface ContainerDrainWitness {
  messageCount: number;
  lastMessageID: string | null;
  timeUpdated: number;
  childIDs: readonly string[];
}

export interface ContainerDrainRecord {
  id: string;
  sourceInstance: string;
  targetInstance: string | null;
  scopeKind: ContainerDrainScopeKind;
  scopeID: string;
  state: ContainerDrainState;
  created: number;
  updated: number;
  error: string | null;
}

export interface ContainerDrainSessionRecord {
  drainID: string;
  sessionID: string;
  state: ContainerDrainSessionState;
  witness: ContainerDrainWitness | null;
  attempts: number;
  reason: string | null;
  updated: number;
}

export interface CreateStartingDrainInput {
  id?: string;
  sourceInstance: string;
  targetInstance?: string | null;
  scopeKind: ContainerDrainScopeKind;
  scopeID: string;
}

export interface ContainerDrainSessionOptions {
  witness?: ContainerDrainWitness | null;
  attempts?: number;
  reason?: string | null;
}

export interface ContainerDrainSessionsOptions {
  witness?:
    | ContainerDrainWitness
    | ReadonlyMap<string, ContainerDrainWitness>
    | null;
  attempts?: number;
  reason?: string | null;
}

const drainColumns = `
  id, source_instance, target_instance, scope_kind, scope_id,
  state, created, updated, error`;

const sessionColumns = `
  drain_id, session_id, state, witness_count, witness_last_id,
  witness_updated, witness_children, attempts, reason, updated`;

const scopeKinds = new Set<ContainerDrainScopeKind>([
  "program",
  "project",
  "other",
]);

const sessionStatesSet = new Set<ContainerDrainSessionState>([
  "pending",
  "imported",
  "transferred",
  "blocked",
  "failed",
]);

function nonNegativeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function encodeWitness(
  witness: ContainerDrainWitness,
): [number, string | null, number, string] {
  const count = nonNegativeInt(witness.messageCount, "witness message count");
  const updated = nonNegativeInt(witness.timeUpdated, "witness timestamp");
  const lastID = witness.lastMessageID === null
    ? null
    : key(witness.lastMessageID);
  if (!Array.isArray(witness.childIDs)) {
    throw new TypeError("Invalid witness child list");
  }
  const children = witness.childIDs.map(key);
  return [count, lastID, updated, JSON.stringify(children)];
}

function decodeDrain(
  row: Record<string, unknown> | undefined,
): ContainerDrainRecord | undefined {
  if (!row) return undefined;
  return {
    id: String(row.id),
    sourceInstance: String(row.source_instance),
    targetInstance: row.target_instance === null
      ? null
      : String(row.target_instance),
    scopeKind: row.scope_kind as ContainerDrainScopeKind,
    scopeID: String(row.scope_id),
    state: row.state as ContainerDrainState,
    created: Number(row.created),
    updated: Number(row.updated),
    error: row.error === null ? null : String(row.error),
  };
}

function decodeSession(
  row: Record<string, unknown>,
): ContainerDrainSessionRecord {
  const hasWitness = row.witness_count !== null && row.witness_updated !== null;
  const witness: ContainerDrainWitness | null = hasWitness
    ? {
      messageCount: Number(row.witness_count),
      lastMessageID: row.witness_last_id === null
        ? null
        : String(row.witness_last_id),
      timeUpdated: Number(row.witness_updated),
      childIDs: row.witness_children === null
        ? []
        : parseJson(String(row.witness_children)) as string[],
    }
    : null;
  return {
    drainID: String(row.drain_id),
    sessionID: String(row.session_id),
    state: row.state as ContainerDrainSessionState,
    witness,
    attempts: Number(row.attempts),
    reason: row.reason === null ? null : String(row.reason),
    updated: Number(row.updated),
  };
}

/** Durable container upgrade drains and per-session handoff states. */
export class ContainerDrainsStore {
  constructor(readonly db: OtkDb, readonly now: () => number = Date.now) {}

  createStarting(
    input: CreateStartingDrainInput,
    tx?: StoreWrite,
  ): ContainerDrainRecord {
    const id = key(input.id ?? crypto.randomUUID());
    const source = key(input.sourceInstance);
    const target = input.targetInstance == null
      ? null
      : key(input.targetInstance);
    if (target !== null && target === source) {
      throw new TypeError("Drain source and target instances must differ");
    }
    if (!scopeKinds.has(input.scopeKind)) {
      throw new TypeError("Invalid container drain scope kind");
    }
    const scopeID = key(input.scopeID);
    return this.db.write(() => {
      const time = nonNegativeInt(this.now(), "drain timestamp");
      this.db.connection.prepare(
        `INSERT INTO container_drains
           (id, source_instance, target_instance, scope_kind, scope_id,
            state, created, updated, error)
         VALUES (?, ?, ?, ?, ?, 'starting', ?, ?, NULL)`,
      ).run(id, source, target, input.scopeKind, scopeID, time, time);
      return this.get(id)!;
    }, tx);
  }

  setTarget(
    id: string,
    targetInstance: string,
    tx?: StoreWrite,
  ): ContainerDrainRecord {
    const drainID = key(id);
    const target = key(targetInstance);
    return this.db.write(() => {
      const existing = this.get(drainID);
      if (!existing) throw new Error("Unknown container drain");
      if (existing.state !== "starting") {
        throw new Error(
          "Container drain target can only be set while starting",
        );
      }
      if (existing.sourceInstance === target) {
        throw new TypeError("Drain source and target instances must differ");
      }
      const time = nonNegativeInt(this.now(), "drain timestamp");
      const result = this.db.connection.prepare(
        `UPDATE container_drains
         SET target_instance = ?, updated = ?
         WHERE id = ? AND state = 'starting'`,
      ).run(target, time, drainID);
      if (result.changes !== 1) {
        throw new Error("Container drain target update failed");
      }
      return this.get(drainID)!;
    }, tx);
  }

  activate(id: string, tx?: StoreWrite): ContainerDrainRecord {
    const drainID = key(id);
    return this.db.write(() => {
      const existing = this.get(drainID);
      if (!existing) throw new Error("Unknown container drain");
      if (existing.state !== "starting") {
        throw new Error("Container drain can only activate from starting");
      }
      if (existing.targetInstance === null) {
        throw new Error(
          "Container drain requires a target instance before activation",
        );
      }
      const time = nonNegativeInt(this.now(), "drain timestamp");
      const result = this.db.connection.prepare(
        `UPDATE container_drains
         SET state = 'active', updated = ?, error = NULL
         WHERE id = ? AND state = 'starting' AND target_instance IS NOT NULL`,
      ).run(time, drainID);
      if (result.changes !== 1) {
        throw new Error("Container drain activation failed");
      }
      return this.get(drainID)!;
    }, tx);
  }

  get(id: string): ContainerDrainRecord | undefined {
    return decodeDrain(
      this.db.connection.prepare(
        `SELECT ${drainColumns} FROM container_drains WHERE id = ?`,
      ).get(key(id)),
    );
  }

  activeForInstance(instanceID: string): ContainerDrainRecord | undefined {
    const instance = key(instanceID);
    return decodeDrain(
      this.db.connection.prepare(
        `SELECT ${drainColumns} FROM container_drains
         WHERE state IN ('starting', 'active')
           AND (source_instance = ? OR target_instance = ?)
         ORDER BY created DESC, id DESC LIMIT 1`,
      ).get(instance, instance),
    );
  }

  activeForScope(
    scopeKind: ContainerDrainScopeKind,
    scopeID: string,
  ): ContainerDrainRecord | undefined {
    if (!scopeKinds.has(scopeKind)) {
      throw new TypeError("Invalid container drain scope kind");
    }
    return decodeDrain(
      this.db.connection.prepare(
        `SELECT ${drainColumns} FROM container_drains
         WHERE state IN ('starting', 'active')
           AND scope_kind = ? AND scope_id = ?
         ORDER BY created DESC, id DESC LIMIT 1`,
      ).get(scopeKind, key(scopeID)),
    );
  }

  latestForInstance(instanceID: string): ContainerDrainRecord | undefined {
    const instance = key(instanceID);
    return decodeDrain(
      this.db.connection.prepare(
        `SELECT ${drainColumns} FROM container_drains
         WHERE source_instance = ? OR target_instance = ?
         ORDER BY updated DESC, created DESC, id DESC LIMIT 1`,
      ).get(instance, instance),
    );
  }

  listTransferredSessions(): Array<
    { sourceInstance: string; sessionID: string }
  > {
    return this.db.connection.prepare(
      `SELECT d.source_instance, s.session_id
       FROM container_drain_sessions s
       JOIN container_drains d ON d.id = s.drain_id
       WHERE s.state = 'transferred'
       ORDER BY d.created ASC, s.session_id ASC`,
    ).all().map((row) => ({
      sourceInstance: String(row.source_instance),
      sessionID: String(row.session_id),
    }));
  }

  listPendingImportSessions(): Array<
    { targetInstance: string; sessionID: string }
  > {
    return this.db.connection.prepare(
      `SELECT d.target_instance, s.session_id
       FROM container_drain_sessions s
       JOIN container_drains d ON d.id = s.drain_id
       WHERE s.state = 'imported'
         AND d.state IN ('active', 'cancelled', 'failed')
         AND d.target_instance IS NOT NULL
       ORDER BY d.created ASC, s.session_id ASC`,
    ).all().map((row) => ({
      targetInstance: String(row.target_instance),
      sessionID: String(row.session_id),
    }));
  }

  /** Unremoved target-side imported copies belonging to cancelled or failed drains. */
  listPendingImportCleanups(): Array<
    { drainID: string; targetInstance: string; sessionID: string }
  > {
    return this.db.connection.prepare(
      `SELECT s.drain_id, d.target_instance, s.session_id
       FROM container_drain_sessions s
       JOIN container_drains d ON d.id = s.drain_id
       WHERE s.state = 'imported'
         AND d.state IN ('cancelled', 'failed')
         AND d.target_instance IS NOT NULL
       ORDER BY d.created ASC, s.session_id ASC`,
    ).all().map((row) => ({
      drainID: String(row.drain_id),
      targetInstance: String(row.target_instance),
      sessionID: String(row.session_id),
    }));
  }

  /** Remove a durable pending-import record once its target copy is cleaned up or owned. */
  clearImportedSession(
    drainID: string,
    sessionID: string,
    tx?: StoreWrite,
  ): boolean {
    const id = key(drainID);
    const session = key(sessionID);
    return this.db.write(() => {
      const result = this.db.connection.prepare(
        `DELETE FROM container_drain_sessions
         WHERE drain_id = ? AND session_id = ? AND state = 'imported'`,
      ).run(id, session);
      return result.changes > 0;
    }, tx);
  }

  listIncomplete(): ContainerDrainRecord[] {
    return this.db.connection.prepare(
      `SELECT ${drainColumns} FROM container_drains
       WHERE state IN ('starting', 'active')
       ORDER BY created ASC, id ASC`,
    ).all().map((row) => decodeDrain(row)!);
  }

  listCancelled(): ContainerDrainRecord[] {
    return this.db.connection.prepare(
      `SELECT ${drainColumns} FROM container_drains
       WHERE state = 'cancelled' AND target_instance IS NOT NULL
       ORDER BY updated DESC, created DESC, id DESC`,
    ).all().map((row) => decodeDrain(row)!);
  }

  setSessionState(
    drainID: string,
    sessionID: string,
    state: ContainerDrainSessionState,
    options: ContainerDrainSessionOptions = {},
    tx?: StoreWrite,
  ): ContainerDrainSessionRecord {
    const [record] = this.setSessionStates(
      drainID,
      [sessionID],
      state,
      options,
      tx,
    );
    return record;
  }

  setSessionStates(
    drainID: string,
    sessionIDs: readonly string[],
    state: ContainerDrainSessionState,
    options: ContainerDrainSessionsOptions = {},
    tx?: StoreWrite,
  ): ContainerDrainSessionRecord[] {
    const id = key(drainID);
    if (!sessionStatesSet.has(state)) {
      throw new TypeError("Invalid container drain session state");
    }
    const ids = [...new Set(sessionIDs.map(key))];
    const attempts = options.attempts === undefined
      ? undefined
      : nonNegativeInt(options.attempts, "drain session attempts");
    const reason = options.reason == null ? null : key(options.reason);
    if (!ids.length) return [];
    const witnessMap = options.witness instanceof Map
      ? options.witness as ReadonlyMap<string, ContainerDrainWitness>
      : undefined;
    const sharedWitness: ContainerDrainWitness | null | undefined = witnessMap
      ? undefined
      : (options.witness as ContainerDrainWitness | null | undefined);
    const hasWitnessUpdate = options.witness !== undefined;
    return this.db.write(() => {
      const time = nonNegativeInt(this.now(), "drain session timestamp");
      const updateWitnessSql = hasWitnessUpdate
        ? `witness_count = excluded.witness_count,
           witness_last_id = excluded.witness_last_id,
           witness_updated = excluded.witness_updated,
           witness_children = excluded.witness_children,`
        : "";
      const updateAttemptsSql = attempts !== undefined
        ? "attempts = excluded.attempts,"
        : "";
      const upsert = this.db.connection.prepare(
        `INSERT INTO container_drain_sessions
           (drain_id, session_id, state, witness_count, witness_last_id,
            witness_updated, witness_children, attempts, reason, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(drain_id, session_id) DO UPDATE SET
           state = excluded.state,
           ${updateWitnessSql}
           ${updateAttemptsSql}
           reason = excluded.reason,
           updated = excluded.updated`,
      );
      const select = this.db.connection.prepare(
        `SELECT ${sessionColumns} FROM container_drain_sessions
         WHERE drain_id = ? AND session_id = ?`,
      );
      const written: ContainerDrainSessionRecord[] = [];
      for (const sessionID of ids) {
        const witness = witnessMap
          ? witnessMap.get(sessionID) ?? null
          : sharedWitness ?? null;
        const [count, lastID, witnessUpdated, children] = witness
          ? encodeWitness(witness)
          : [null, null, null, null];
        upsert.run(
          id,
          sessionID,
          state,
          count,
          lastID,
          witnessUpdated,
          children,
          attempts ?? 0,
          reason,
          time,
        );
        written.push(decodeSession(select.get(id, sessionID)!));
      }
      return written;
    }, tx);
  }

  sessionStates(drainID: string): ContainerDrainSessionRecord[] {
    return this.db.connection.prepare(
      `SELECT ${sessionColumns} FROM container_drain_sessions
       WHERE drain_id = ?
       ORDER BY session_id ASC`,
    ).all(key(drainID)).map((row) => decodeSession(row));
  }

  /** On startup, give exhausted trees in a still-active drain a fresh attempt budget. */
  resetFailedSessions(drainID: string, tx?: StoreWrite): void {
    const id = key(drainID);
    this.db.write(() => {
      const time = nonNegativeInt(this.now(), "drain session timestamp");
      this.db.connection.prepare(
        `UPDATE container_drain_sessions
         SET state = 'pending', attempts = 0, reason = NULL, updated = ?
         WHERE drain_id = ? AND state = 'failed'
           AND EXISTS (SELECT 1 FROM container_drains
                       WHERE id = ? AND state = 'active')`,
      ).run(time, id, id);
    }, tx);
  }

  complete(id: string, tx?: StoreWrite): ContainerDrainRecord {
    const drainID = key(id);
    return this.db.write(() => {
      const existing = this.get(drainID);
      if (!existing) throw new Error("Unknown container drain");
      if (existing.state !== "active") {
        throw new Error("Container drain can only complete from active");
      }
      const time = nonNegativeInt(this.now(), "drain timestamp");
      this.db.connection.prepare(
        `UPDATE container_drains
         SET state = 'completed', updated = ?, error = NULL
         WHERE id = ? AND state = 'active'`,
      ).run(time, drainID);
      return this.get(drainID)!;
    }, tx);
  }

  cancel(id: string, tx?: StoreWrite): ContainerDrainRecord {
    const drainID = key(id);
    return this.db.write(() => {
      const existing = this.get(drainID);
      if (!existing) throw new Error("Unknown container drain");
      if (existing.state !== "starting" && existing.state !== "active") {
        throw new Error("Container drain is already settled");
      }
      const time = nonNegativeInt(this.now(), "drain timestamp");
      this.db.connection.prepare(
        `UPDATE container_drains
         SET state = 'cancelled', updated = ?
         WHERE id = ? AND state IN ('starting', 'active')`,
      ).run(time, drainID);
      return this.get(drainID)!;
    }, tx);
  }

  fail(id: string, error: string, tx?: StoreWrite): ContainerDrainRecord {
    const drainID = key(id);
    const message = key(error);
    return this.db.write(() => {
      const existing = this.get(drainID);
      if (!existing) throw new Error("Unknown container drain");
      if (existing.state !== "starting" && existing.state !== "active") {
        throw new Error("Container drain is already settled");
      }
      const time = nonNegativeInt(this.now(), "drain timestamp");
      this.db.connection.prepare(
        `UPDATE container_drains
         SET state = 'failed', updated = ?, error = ?
         WHERE id = ? AND state IN ('starting', 'active')`,
      ).run(time, message, drainID);
      return this.get(drainID)!;
    }, tx);
  }
}
