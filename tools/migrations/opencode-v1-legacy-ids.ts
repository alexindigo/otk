// SPDX-License-Identifier: LGPL-3.0-only
import { opencodeV1SessionID } from "@otk/harness-opencode-v1";
import type { OtkDb } from "@otk/store";
import { createSessionReferenceUpgrade } from "../../core/features/session-ids.ts";
import type { MigrationResult } from "./state.ts";

export function migrateLegacyIds(store: OtkDb): MigrationResult {
  const mapping = new Map<string, string>();
  createSessionReferenceUpgrade(function convert(id) {
    const next = opencodeV1SessionID.legacy(id);
    if (next !== id) mapping.set(id, next);
    return next;
  }, { name: "opencode-v1-session-ids" })(store);
  return {
    candidates: mapping.size,
    rewritten: mapping.size,
    collisionsRejected: 0,
    examples: [...mapping].slice(0, 10),
  };
}
