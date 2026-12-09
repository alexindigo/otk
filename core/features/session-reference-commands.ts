// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, WriterRegistry } from "@otk/store";
import { isSessionID } from "@otk/protocol";
import {
  createSessionReferenceUpgrade,
  planOpencodeV1ReferenceMapping,
  sessionReferenceMarker,
  sessionReferenceQueries,
  v1ReferenceMarker,
} from "./session-ids.ts";
import {
  collectOpencodeV2References,
  type OpencodeV2ReferenceCodec,
  rewriteOpencodeV2References,
  v2ReferenceMarker,
} from "./opencode-v2-upgrade.ts";

export type SessionReferenceGeneration = Readonly<{
  instanceID: "host";
  kind: "opencode-v1" | "opencode-v2-server";
  generation: number;
}>;
export type SessionReferenceUpgradeInput = Readonly<{
  owner: SessionReferenceGeneration;
  /** Required for unmarked V2: every ID sent for proof, including unproven IDs. */
  candidateIDs?: readonly string[];
  mapping: readonly (readonly [source: string, target: string])[];
}>;
type SessionReferenceCodecs = {
  v1: (id: string) => string;
  v2: OpencodeV2ReferenceCodec;
};
export type SessionReferenceWriteCommands = {
  sessionReferenceUpgrade: {
    input: SessionReferenceUpgradeInput;
    result: "applied" | "already-applied" | "not-needed";
  };
};

export { planOpencodeV1ReferenceMapping } from "./session-ids.ts";

function validateAuthority(
  owner: SessionReferenceGeneration,
  authority: SessionReferenceGeneration | undefined,
): void {
  if (
    !authority || !owner || owner.instanceID !== "host" ||
    owner.instanceID !== authority.instanceID ||
    owner.kind !== authority.kind ||
    (owner.kind !== "opencode-v1" && owner.kind !== "opencode-v2-server") ||
    !Number.isSafeInteger(owner.generation) || owner.generation < 1 ||
    owner.generation !== authority.generation
  ) throw new Error("Unproved or stale session reference upgrade authority");
}

function validateCandidateInventory(
  candidateIDs: SessionReferenceUpgradeInput["candidateIDs"],
  current: ReadonlyMap<string, string>,
): void {
  if (!Array.isArray(candidateIDs) || candidateIDs.length !== current.size) {
    throw new Error("Stale or invalid session reference candidate inventory");
  }
  const supplied = new Set(candidateIDs);
  for (const id of current.keys()) {
    if (!supplied.has(id)) {
      throw new Error("Stale or invalid session reference candidate inventory");
    }
  }
}

function validateMapping(
  mapping: SessionReferenceUpgradeInput["mapping"],
  expectedTarget: (source: string) => string | undefined,
): Map<string, string> {
  if (!Array.isArray(mapping)) {
    throw new Error("Invalid session reference upgrade mapping");
  }
  const result = new Map<string, string>();
  for (const pair of mapping) {
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw new Error("Invalid session reference upgrade mapping");
    }
    const [source, target] = pair;
    if (
      typeof source !== "string" || !isSessionID(target) ||
      source === target || result.has(source) ||
      expectedTarget(source) !== target
    ) throw new Error("Invalid session reference upgrade mapping");
    result.set(source, target);
  }
  return result;
}

/**
 * `authority` comes from application-owned startup configuration, not from a
 * command. The caller retains the matching instance lifetime through the ack
 * and must let rejection escape any composed write. Native proof is collected
 * on main; these local codecs only scope and validate the detached mapping.
 */
export function sessionReferenceUpgradeRegistry(
  db: OtkDb,
  codecs: SessionReferenceCodecs,
  authority: SessionReferenceGeneration | undefined,
): WriterRegistry<SessionReferenceWriteCommands> {
  const expected = authority && { ...authority };
  const queries = sessionReferenceQueries(db.connection);
  return {
    sessionReferenceUpgrade({ owner, candidateIDs, mapping }, tx) {
      if (tx === undefined) {
        throw new Error("Missing session reference write scope");
      }
      return db.write(() => {
        validateAuthority(owner, expected);
        const v1 = owner.kind === "opencode-v1";
        const marker = sessionReferenceMarker(
          queries,
          v1 ? v1ReferenceMarker : v2ReferenceMarker,
        );
        // This marker signifies a completed takeover of the proven subset,
        // not proof that every source ID was owned by the new provider.
        if (marker) {
          if (marker.version !== 1) {
            throw new Error("Unsupported session reference upgrade marker");
          }
          return "already-applied";
        }
        if (v1) {
          const targets = new Map(
            planOpencodeV1ReferenceMapping(queries, codecs.v1),
          );
          const mapped = validateMapping(mapping, (id) => targets.get(id));
          if (mapped.size !== targets.size) {
            throw new Error(
              "Incomplete or stale session reference upgrade mapping",
            );
          }
          createSessionReferenceUpgrade((id) => mapped.get(id) ?? id)(db, tx);
        } else {
          const candidates = collectOpencodeV2References(
            queries,
            codecs.v2.source,
          );
          validateCandidateInventory(candidateIDs, candidates);
          const mapped = validateMapping(mapping, (id) => {
            const native = candidates.get(id);
            return native === undefined ? undefined : codecs.v2.target(native);
          });
          if (!mapped.size) return "not-needed";
          rewriteOpencodeV2References(db, mapped, tx);
        }
        return "applied";
      }, tx);
    },
  };
}
