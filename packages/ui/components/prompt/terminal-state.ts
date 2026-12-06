// SPDX-License-Identifier: LGPL-3.0-only
import type { EntityState } from "@otk/protocol";

export function composerTerminalState(terminals: EntityState["terminals"]) {
  const present = (terminals?.count ?? 0) > 0;
  const hint = !present
    ? undefined
    : terminals!.running > 0
    ? "Terminal: running"
    : "Terminal open";
  return { present, hint };
}
