// SPDX-License-Identifier: LGPL-3.0-only
import type { DigestPort } from "@otk/harness";
import type { OtkDb, StoreQueries, StoreWrite } from "@otk/store";
import type { InstanceRuntime } from "../instances.ts";
import {
  collectSessionReferences,
  createSessionReferenceUpgrade,
  type ReferenceConversion,
  sessionReferenceMarker,
  sessionReferenceQueries,
  type SessionReferenceUpgrade,
  visitLayoutReferences,
} from "./session-ids.ts";

export const v2ReferenceMarker = "opencode-v2-source-ids";
export type OpencodeV2ReferenceCodec = {
  source(value: string): string | undefined;
  target(native: string): string;
};

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
// Only this server's origin owns "local"; remote IDs remain browser-owned.
const local = (location: Record<string, unknown>) =>
  location.sidecarId === "local";

/** Feature allowlists only. Never rewrite arbitrary IDs or scope_resource. */
function receipt(
  kind: string,
  value: unknown,
  convert: ReferenceConversion,
): void {
  const field = (row: Record<string, unknown>, key: string) => {
    if (typeof row[key] === "string") {
      row[key] = convert(row[key], `request.${kind}.${key}`);
    }
  };
  const task = (row: unknown) => {
    if (object(row) && Array.isArray(row.sessions)) {
      row.sessions = row.sessions.map((id) =>
        typeof id === "string" ? convert(id, "request.task.sessions") : id
      );
    }
  };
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
    value.enabled = value.enabled.map((id) =>
      typeof id === "string"
        ? convert(id, "request.approval-policy.enabled")
        : id
    );
  }
  if (
    kind === "preferences" && object(value.shellLayout)
  ) {
    visitLayoutReferences(value.shellLayout, convert, local);
  }
}

function requestReferences(store: StoreQueries) {
  return store.all(
    "SELECT principal,client_id,intent_key,scope_session,receipt_kind,receipt_json FROM request_receipts",
  );
}

function parseReceipt(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // Preserve malformed receipts byte-for-byte. Transformation errors are
    // deliberately outside this catch and must abort the whole write.
    return undefined;
  }
}

/** Candidate inventory for main's provider proof, not proof in its own right. */
export function collectOpencodeV2References(
  store: StoreQueries,
  source: OpencodeV2ReferenceCodec["source"],
  requests = requestReferences(store),
): Map<string, string> {
  const candidates = new Map<string, string>();
  const collect = (id: string): string => {
    const native = source(id);
    if (native !== undefined) candidates.set(id, native);
    return id;
  };
  // A permission journal payload is rewritten when its ID was independently
  // proven, but it cannot nominate an ID for the provider takeover.
  collectSessionReferences(store, collect, local, false);
  for (const row of requests) {
    if (typeof row.scope_session === "string") collect(row.scope_session);
    if (typeof row.receipt_json === "string") {
      receipt(
        String(row.receipt_kind),
        parseReceipt(row.receipt_json),
        collect,
      );
    }
  }
  return candidates;
}

/** Materialize only the positive proof intersection, detached from provider state. */
export function provenOpencodeV2ReferenceMapping(
  candidates: ReadonlyMap<string, string>,
  proof: readonly string[],
  target: OpencodeV2ReferenceCodec["target"],
): readonly (readonly [string, string])[] {
  const proven = new Set(proof);
  return [...candidates].filter(([, native]) => proven.has(native)).map(
    ([id, native]) => [id, target(native)] as const,
  );
}

export function rewriteOpencodeV2References(
  store: OtkDb,
  mapping: ReadonlyMap<string, string>,
  tx?: StoreWrite,
  legacyRequests?: ReturnType<typeof requestReferences>,
): void {
  createSessionReferenceUpgrade((id) => mapping.get(id) ?? id, {
    name: v2ReferenceMarker,
    collisions: "reject",
    location: local,
    references: (store, convert) => {
      const db = store.connection;
      const update = db.prepare(
        "UPDATE request_receipts SET scope_session=?,receipt_json=? WHERE principal=? AND client_id=? AND intent_key=?",
      );
      for (
        const row of legacyRequests ??
          requestReferences(sessionReferenceQueries(db))
      ) {
        let json = row.receipt_json;
        if (typeof json === "string") {
          const value = parseReceipt(json);
          const original = JSON.stringify(value);
          receipt(String(row.receipt_kind), value, convert);
          const changed = JSON.stringify(value);
          if (changed !== original) json = changed!;
        }
        const scope = typeof row.scope_session === "string"
          ? convert(row.scope_session, "request.scope_session")
          : null;
        update.run(scope, json, row.principal, row.client_id, row.intent_key);
      }
    },
  })(store, tx);
}

export function createOpencodeV2Upgrade(
  digest: Pick<DigestPort, "start" | "read" | "stop">,
  codec: OpencodeV2ReferenceCodec,
  signal = new AbortController().signal,
): SessionReferenceUpgrade {
  // This is a takeover of the legacy host, not a V2-provider-wide upgrade.
  return { owner: "host", kind: "opencode-v2-server", run, runDurable };

  async function runDurable(
    { queries, authority, write }: Parameters<
      NonNullable<SessionReferenceUpgrade["runDurable"]>
    >[0],
    owner: InstanceRuntime,
  ): Promise<void> {
    if (sessionReferenceMarker(queries, v2ReferenceMarker)) return;
    const publication = owner.publication();
    if (
      !publication.active() || publication.generation !== authority.generation
    ) return;
    const candidates = collectOpencodeV2References(queries, codec.source);
    if (!candidates.size) return;
    await owner.startBeforeCore("digest", digest);
    const proof = await digest.read("opcv2.upgrade", {
      ids: [...candidates.values()],
    }, { owner: "upgrade:opencode-v2", priority: "user", signal });
    signal.throwIfAborted();
    if (!publication.active()) return;
    const mapping = provenOpencodeV2ReferenceMapping(
      candidates,
      proof,
      codec.target,
    );
    if (mapping.length) {
      await write({
        owner: authority,
        candidateIDs: [...candidates.keys()],
        mapping,
      });
    }
  }

  async function run(
    store: OtkDb,
    owner: InstanceRuntime,
  ) {
    const queries = sessionReferenceQueries(store.connection);
    if (sessionReferenceMarker(queries, v2ReferenceMarker)) return;
    // Retain the direct startup path's inventory and proof semantics until cutover.
    const requests = requestReferences(queries);
    const candidates = collectOpencodeV2References(
      queries,
      codec.source,
      requests,
    );
    if (!candidates.size) return;
    await owner.startBeforeCore("digest", digest);
    const proof = await digest.read("opcv2.upgrade", {
      ids: [...candidates.values()],
    }, { owner: "upgrade:opencode-v2", priority: "user", signal });
    signal.throwIfAborted();
    if (!proof.length) return;
    const mapping = new Map(
      provenOpencodeV2ReferenceMapping(candidates, proof, codec.target),
    );
    if (mapping.size) {
      rewriteOpencodeV2References(store, mapping, undefined, requests);
    }
  }
}
