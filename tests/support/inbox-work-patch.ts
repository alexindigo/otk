// SPDX-License-Identifier: LGPL-3.0-only
import type { EntityState, ServerFrame } from "@otk/protocol";

export function hasSessionWork(
  frame: ServerFrame,
  sessionID: string,
  mode: "work" | "native-run",
): boolean {
  function matches(entity: EntityState | null): boolean {
    return entity?.kind === "session" && entity.id === sessionID &&
      entity.evidence?.work === true &&
      (mode === "work" || entity.evidence.nativeRun === true);
  }

  switch (frame.t) {
    case "inbox.patch":
      return frame.ops.some((op) =>
        op.op === "entity.upsert" && matches(op.value)
      );
    case "inbox.snapshot":
      return Object.values(frame.inbox.entities ?? {}).some(matches);
    case "inbox.selectedEntity":
      return frame.sessionID === sessionID && matches(frame.value);
    default:
      return false;
  }
}
