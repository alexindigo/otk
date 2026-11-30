// SPDX-License-Identifier: LGPL-3.0-only
import { type DiscoveredRoot, entityKey, taskEntityID } from "@otk/protocol";
import type { EntityStateStore } from "./entity-state.ts";

export function discoveredScopes(
  directory: string,
  directories: readonly string[] = [],
): string[] {
  return [...new Set([directory, ...directories])].map((scope) =>
    entityKey("task", taskEntityID("discovered", scope))
  );
}

/** The checkout entity publishes membership, not just a cardinality hint. */
export function discoveredMembership(
  store: EntityStateStore,
  keys: readonly string[],
): ReadonlyMap<string, DiscoveredRoot> {
  const roots = new Map<string, DiscoveredRoot>();
  for (const key of keys) {
    for (const row of store.get(key)?.discovered?.roster ?? []) {
      roots.set(row.id, row);
    }
  }
  return roots;
}
