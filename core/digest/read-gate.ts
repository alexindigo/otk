// SPDX-License-Identifier: LGPL-3.0-only
export { ReadAdmission as DigestReadGate } from "@otk/harness";
import type { DigestPriority, NativeReadLane } from "@otk/harness";

/** Attention can displace optional I/O without borrowing foreground capacity. */
export function isEssentialTurn(priority: DigestPriority | undefined): boolean {
  return priority === "interactive" || priority === "attention";
}

/** Only an interactive worker turn borrows foreground native capacity. */
export function digestReadLane(
  lane: NativeReadLane,
  interactive: boolean,
  catalog = false,
): NativeReadLane {
  if (lane === "isolated" || lane === "activity") return lane;
  if (catalog && interactive) return "catalog";
  if (!interactive) return "background";
  return lane === "background" ? "interactive" : lane;
}
