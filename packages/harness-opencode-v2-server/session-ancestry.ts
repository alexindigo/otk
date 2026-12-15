// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionFact } from "@otk/contract";

export type SessionLookup = (
  id: string,
) => { parentID?: SessionFact["parentID"] | string } | undefined;

/** Follow positive native parent edges, stopping at a missing or repeated key. */
export function sessionAncestors(id: string, lookup: SessionLookup): string[] {
  const seen = new Set([id]), ancestors: string[] = [];
  let parent = lookup(id)?.parentID;
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    ancestors.push(parent);
    parent = lookup(parent)?.parentID;
  }
  return ancestors;
}

export function belongsToSession(
  id: string,
  root: string,
  lookup: SessionLookup,
): boolean {
  return id === root || sessionAncestors(id, lookup).includes(root);
}
