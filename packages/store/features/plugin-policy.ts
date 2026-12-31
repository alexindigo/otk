// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";

export type PluginSource = "builtin" | "user";
export interface PluginPolicy {
  source: PluginSource;
  pluginId: string;
  enabled: boolean;
  approvedDigest?: string;
  revision: number;
  updatedAt: number;
}
export interface PluginControl {
  source: PluginSource;
  pluginId: string;
  controlId: string;
  sessionID: string;
  enabled: boolean;
  baselineTerminal: number;
  revision: number;
  updatedAt: number;
}
export interface PluginEffect {
  source: PluginSource;
  pluginId: string;
  controlId: string;
  sessionID: string;
  occurrenceKey: string;
  messageID: string;
  state: "admitted" | "delivered" | "withdrawn" | "failed" | "unknown";
  proposedAt: number;
  settledAt?: number;
  createdAt: number;
  updatedAt: number;
}
export const pluginPolicyMigrations: FeatureMigrations = {
  feature: "plugin-policy",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/plugin-policy/001.sql", import.meta.url),
  }],
};

function policyRow(row: Record<string, unknown>): PluginPolicy {
  return {
    source: row.source as PluginSource,
    pluginId: String(row.plugin_id),
    enabled: row.enabled === 1,
    approvedDigest: row.approved_digest == null
      ? undefined
      : String(row.approved_digest),
    revision: Number(row.revision),
    updatedAt: Number(row.updated_at),
  };
}
function controlRow(row: Record<string, unknown>): PluginControl {
  return {
    ...policyRow(row),
    controlId: String(row.control_id),
    sessionID: String(row.session_id),
    baselineTerminal: Number(row.baseline_terminal),
  };
}
function effectRow(row: Record<string, unknown>): PluginEffect {
  return {
    source: row.source as PluginSource,
    pluginId: String(row.plugin_id),
    controlId: String(row.plugin_id_control),
    sessionID: String(row.session_id),
    occurrenceKey: String(row.occurrence_key),
    messageID: String(row.message_id),
    state: row.state as PluginEffect["state"],
    proposedAt: Number(row.proposed_at),
    settledAt: row.settled_at == null ? undefined : Number(row.settled_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** Storage only. Approval, eligibility and effect admission belong to the host. */
export class PluginPolicyStore {
  constructor(readonly db: OtkDb) {}

  policy(source: PluginSource, pluginId: string): PluginPolicy | undefined {
    const row = this.db.connection.prepare(
      "SELECT * FROM plugin_policy WHERE source=? AND plugin_id=?",
    ).get(source, pluginId);
    return row && policyRow(row);
  }
  setPolicy(
    input: Omit<PluginPolicy, "revision">,
    tx: StoreWrite,
  ): PluginPolicy {
    return this.db.write(() => {
      this.db.connection.prepare(
        "INSERT INTO plugin_policy(source,plugin_id,enabled,approved_digest,revision,updated_at) VALUES(?,?,?,?,1,?) ON CONFLICT(source,plugin_id) DO UPDATE SET enabled=excluded.enabled,approved_digest=excluded.approved_digest,revision=revision+1,updated_at=excluded.updated_at",
      ).run(
        input.source,
        input.pluginId,
        Number(input.enabled),
        input.approvedDigest ?? null,
        input.updatedAt,
      );
      return this.policy(input.source, input.pluginId)!;
    }, tx);
  }
  controls(sessionID: string): PluginControl[] {
    return this.db.connection.prepare(
      "SELECT * FROM plugin_control_state WHERE session_id=? ORDER BY source,plugin_id,control_id",
    ).all(sessionID).map(controlRow);
  }
  enabledSessions(): PluginControl[] {
    return this.db.connection.prepare(
      "SELECT * FROM plugin_control_state WHERE enabled=1 ORDER BY session_id,source,plugin_id,control_id",
    ).all().map(controlRow);
  }
  setControl(
    input: Omit<PluginControl, "revision">,
    expectedRevision: number | undefined,
    tx: StoreWrite,
  ): PluginControl | undefined {
    return this.db.write(() => {
      const current = this.controls(input.sessionID).find((row) =>
        row.source === input.source && row.pluginId === input.pluginId &&
        row.controlId === input.controlId
      );
      if (
        expectedRevision !== undefined &&
        expectedRevision !== (current?.revision ?? 0)
      ) return undefined;
      this.db.connection.prepare(
        "INSERT INTO plugin_control_state(source,plugin_id,control_id,session_id,enabled,baseline_terminal,revision,updated_at) VALUES(?,?,?,?,?,?,1,?) ON CONFLICT(source,plugin_id,control_id,session_id) DO UPDATE SET enabled=excluded.enabled,baseline_terminal=excluded.baseline_terminal,revision=revision+1,updated_at=excluded.updated_at",
      ).run(
        input.source,
        input.pluginId,
        input.controlId,
        input.sessionID,
        Number(input.enabled),
        input.baselineTerminal,
        input.updatedAt,
      );
      return { ...input, revision: (current?.revision ?? 0) + 1 };
    }, tx);
  }
  deleteSession(sessionID: string, tx: StoreWrite): void {
    this.db.write(() => {
      this.db.connection.prepare(
        "DELETE FROM plugin_control_state WHERE session_id=?",
      ).run(sessionID);
    }, tx);
  }
  effect(
    source: PluginSource,
    pluginId: string,
    sessionID: string,
    occurrenceKey: string,
  ): PluginEffect | undefined {
    const row = this.db.connection.prepare(
      "SELECT * FROM plugin_effects WHERE source=? AND plugin_id=? AND session_id=? AND occurrence_key=?",
    ).get(source, pluginId, sessionID, occurrenceKey);
    return row && effectRow(row);
  }
  recordEffect(input: PluginEffect, tx: StoreWrite): PluginEffect {
    return this.db.write(() => {
      this.db.connection.prepare(
        "INSERT INTO plugin_effects(source,plugin_id,plugin_id_control,session_id,occurrence_key,message_id,state,proposed_at,settled_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,plugin_id,session_id,occurrence_key) DO NOTHING",
      ).run(
        input.source,
        input.pluginId,
        input.controlId,
        input.sessionID,
        input.occurrenceKey,
        input.messageID,
        input.state,
        input.proposedAt,
        input.settledAt ?? null,
        input.createdAt,
        input.updatedAt,
      );
      return this.effect(
        input.source,
        input.pluginId,
        input.sessionID,
        input.occurrenceKey,
      )!;
    }, tx);
  }
  latestEffect(
    source: PluginSource,
    pluginId: string,
    sessionID: string,
  ): PluginEffect | undefined {
    const row = this.db.connection.prepare(
      "SELECT * FROM plugin_effects WHERE source=? AND plugin_id=? AND session_id=? ORDER BY created_at DESC, message_id DESC LIMIT 1",
    ).get(source, pluginId, sessionID);
    return row && effectRow(row);
  }
  settleEffect(
    messageID: string,
    state: Exclude<PluginEffect["state"], "admitted">,
    at: number,
    tx: StoreWrite,
  ): void {
    this.db.write(() => {
      this.db.connection.prepare(
        "UPDATE plugin_effects SET state=?,settled_at=?,updated_at=? WHERE message_id=?",
      ).run(state, at, at, messageID);
    }, tx);
  }
}
