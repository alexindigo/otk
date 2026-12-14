// SPDX-License-Identifier: LGPL-3.0-only
import type { DigestSink } from "@otk/harness";
import type { SessionMetadata } from "@otk/protocol";
import type { FromWorker } from "./protocol.ts";

function metadataTargets(
  entries: readonly SessionMetadata[],
): Record<string, { parentID: string; runID: string }> | undefined {
  let targets: Record<string, { parentID: string; runID: string }> | undefined;
  for (const entry of entries) {
    if (entry.parentID && entry.activity?.runID) {
      targets ??= {};
      targets[entry.id] = {
        parentID: entry.parentID,
        runID: entry.activity.runID,
      };
    }
  }
  return targets;
}

/** Join durable parent-delivery receipts at the single digest publication boundary
 * before catalog, terminal-supervision, or identity rows leave the worker. */
export function attachDeliveryReceipts(
  value: FromWorker,
  delivered: NonNullable<DigestSink["delivered"]>,
): FromWorker {
  if (value.t === "catalog") {
    const targets = metadataTargets(value.entries);
    const facts = new Map(
      delivered(value.entries.map((entry) => entry.id), targets)
        .map((fact) => [fact.id, fact.delivered]),
    );
    return {
      ...value,
      entries: value.entries.map((entry) => ({
        ...entry,
        activity: { ...entry.activity, delivered: facts.get(entry.id) },
      })),
    };
  }
  if (value.t !== "read.result") return value;
  if (
    value.kind === "supervision.terminals" ||
    value.kind === "supervision.terminalsByID"
  ) {
    const children = value.value.filter((entry) => entry.parentID);
    if (!children.length) return value;
    const targets = metadataTargets(children);
    const facts = new Map(
      delivered(children.map((entry) => entry.id), targets)
        .map((fact) => [fact.id, fact.delivered]),
    );
    if (!facts.size) return value;
    return {
      ...value,
      value: value.value.map((entry) => {
        const receipt = facts.get(entry.id);
        return receipt
          ? { ...entry, activity: { ...entry.activity, delivered: receipt } }
          : entry;
      }),
    };
  }
  if (value.kind === "identity.batch") {
    if (!value.value.length) return value;
    const targets: Record<string, { parentID: string; runID: string }> = {};
    let hasTargets = false;
    for (const row of value.value) {
      const parentID = row.parentID ?? row.metadata?.parentID;
      const runID = row.metadata?.activity?.runID;
      if (parentID && runID) {
        targets[row.id] = { parentID, runID };
        hasTargets = true;
      }
    }
    const facts = new Map(
      delivered(
        value.value.map((row) => row.id),
        hasTargets ? targets : undefined,
      ).map((fact) => [fact.id, fact.delivered]),
    );
    if (!facts.size) return value;
    return {
      ...value,
      value: value.value.map((row) => {
        const receipt = facts.get(row.id);
        if (!receipt) return row;
        return {
          ...row,
          delivered: receipt,
          ...(row.metadata
            ? {
              metadata: {
                ...row.metadata,
                activity: { ...row.metadata.activity, delivered: receipt },
              },
            }
            : {}),
        };
      }),
    };
  }
  return value;
}
