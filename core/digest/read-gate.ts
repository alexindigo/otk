// SPDX-License-Identifier: LGPL-3.0-only
export { ReadAdmission as DigestReadGate } from "@otk/harness";
import type { NativeReadLane } from "@otk/harness";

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
