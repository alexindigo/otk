// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { opencodeV1SessionID } from "@otk/harness-opencode-v1";
import {
  opencodeV2SessionID,
  V2NativeDb,
} from "@otk/harness-opencode-v2-server";
import type { OtkDb } from "@otk/store";
import { createSessionReferenceUpgrade } from "../../core/features/session-ids.ts";
import type { MigrationResult } from "./state.ts";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Feature allowlists only. Never rewrite arbitrary IDs or scope_resource. */
function receipt(
  kind: string,
  value: unknown,
  convert: (id: string, field: string) => string,
): void {
  function field(row: Record<string, unknown>, key: string) {
    if (typeof row[key] === "string") {
      row[key] = convert(row[key], `request.${kind}.${key}`);
    }
  }
  function task(row: unknown) {
    if (object(row) && Array.isArray(row.sessions)) {
      row.sessions = row.sessions.map(function convertTaskSession(id) {
        return typeof id === "string"
          ? convert(id, "request.task.sessions")
          : id;
      });
    }
  }
  if (kind === "tasks" && Array.isArray(value)) {
    value.forEach(task);
    return;
  }
  if (!object(value)) return;
  if (kind === "session-created" || kind === "session-renamed") {
    field(value, "id");
    field(value, "parentID");
  }
  if (
    [
      "session-rename-intent",
      "session-boundary",
      "session-boundary-intent",
      "project-session",
    ].includes(kind)
  ) field(value, "sessionID");
  if (kind === "task") task(value);
  if (kind === "approval-policy" && Array.isArray(value.enabled)) {
    value.enabled = value.enabled.map(function convertPolicySession(id) {
      return typeof id === "string"
        ? convert(id, "request.approval-policy.enabled")
        : id;
    });
  }
  if (
    kind === "preferences" && object(value.shellLayout) &&
    Array.isArray(value.shellLayout.projectLocations)
  ) {
    for (const location of value.shellLayout.projectLocations) {
      if (object(location) && location.sidecarId === "local") {
        field(location, "sessionID");
      }
    }
  }
}

const name = "opencode-v2-source-ids";

export function migrateV1ToV2(store: OtkDb, path: string): MigrationResult {
  const db = store.connection;
  const result: MigrationResult = {
    candidates: 0,
    proven: 0,
    unproven: 0,
    rewritten: 0,
    collisionsRejected: 0,
    examples: [],
  };
  if (
    db.prepare("SELECT 1 FROM session_reference_upgrades WHERE name=?").get(
      name,
    )
  ) return result;

  const candidates = new Map<string, string>();
  function collect(id: string): string {
    try {
      candidates.set(id, opencodeV1SessionID.decode(id));
    } catch { /* Other codecs and unconvertible values are not candidates. */ }
    return id;
  }
  for (
    const row of db.prepare(
      "SELECT session AS id FROM task_sessions UNION SELECT session FROM session_seen UNION SELECT session FROM session_finishes UNION SELECT session FROM permission_auto UNION SELECT session FROM permission_activity UNION SELECT owner FROM permission_activity WHERE owner IS NOT NULL UNION SELECT session FROM permission_activity_family UNION SELECT scope_session FROM request_receipts WHERE scope_session IS NOT NULL",
    ).all()
  ) collect(String(row.id));
  const requests = db.prepare(
    "SELECT principal,client_id,intent_key,scope_session,receipt_kind,receipt_json FROM request_receipts",
  ).all();
  const layout = db.prepare("SELECT value FROM prefs WHERE key='shellLayout'")
    .get();
  if (typeof layout?.value === "string") {
    try {
      receipt(
        "preferences",
        { shellLayout: parseJson(layout.value) },
        collect,
      );
    } catch { /* Preserve malformed preferences. */ }
  }
  for (const row of requests) {
    if (typeof row.receipt_json === "string") {
      try {
        receipt(
          String(row.receipt_kind),
          parseJson(row.receipt_json),
          collect,
        );
      } catch { /* Preserve malformed receipts byte-for-byte. */ }
    }
  }

  const native = new V2NativeDb(path);
  let proof: string[];
  try {
    result.projectRoots = native.db.prepare(
      "SELECT DISTINCT worktree FROM project ORDER BY worktree",
    ).all().map(function projectRoot(row) {
      return String(row.worktree);
    });
    proof = native.upgrade([...candidates.values()]);
  } finally {
    native.close();
  }
  const proven = new Set(proof);
  const mapping = new Map<string, string>();
  for (const [id, nativeID] of candidates) {
    if (proven.has(nativeID)) {
      mapping.set(id, opencodeV2SessionID.encode(nativeID));
    }
  }
  result.candidates = candidates.size;
  result.proven = mapping.size;
  result.unproven = candidates.size - mapping.size;
  if (!mapping.size) return result;

  function rewriteReceipts(
    _store: OtkDb,
    convert: (value: string, field: string) => string,
  ) {
    const update = db.prepare(
      "UPDATE request_receipts SET scope_session=?,receipt_json=? WHERE principal=? AND client_id=? AND intent_key=?",
    );
    for (const row of requests) {
      let json = row.receipt_json;
      if (typeof json === "string") {
        try {
          const value = parseJson(json), original = JSON.stringify(value);
          receipt(String(row.receipt_kind), value, convert);
          const changed = JSON.stringify(value);
          if (changed !== original) json = changed;
        } catch (error) {
          if (error instanceof Error && error.message.includes("collision")) {
            throw error;
          }
        }
      }
      const scope = typeof row.scope_session === "string"
        ? convert(row.scope_session, "request.scope_session")
        : null;
      update.run(scope, json, row.principal, row.client_id, row.intent_key);
    }
  }

  const rewritten = new Map<string, string>();
  try {
    createSessionReferenceUpgrade(function convert(id) {
      const next = mapping.get(id);
      if (next !== undefined) rewritten.set(id, next);
      return next ?? id;
    }, {
      name,
      collisions: "reject",
      location: function local(location) {
        return location.sidecarId === "local";
      },
      references: rewriteReceipts,
    })(store);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !error.message.startsWith("Session reference upgrade collision at ")
    ) throw error;
    console.error(error.message);
    result.collisionsRejected = 1;
    return result;
  }
  result.rewritten = rewritten.size;
  result.examples = [...rewritten].slice(0, 10);
  return result;
}
