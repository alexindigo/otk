// SPDX-License-Identifier: LGPL-3.0-only
import type { DirtySession } from "@otk/harness";
import type { DigestSessionRecord } from "@otk/store";

/** Transcript changes can affect helpers known only to worker inventory. */
export function helperObservation(
  helperOnMessages: boolean,
  reason: DirtySession["reason"],
  row?: Pick<DigestSessionRecord, "parent_id" | "deleted_at">,
): "changed" | "hint" | undefined {
  if (row?.deleted_at != null) return;
  if (reason === "helper-hint") return "hint";
  if (
    reason === "helper" ||
    (helperOnMessages && reason === "messages" && row?.parent_id)
  ) return "changed";
}
