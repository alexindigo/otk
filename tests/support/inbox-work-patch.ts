// SPDX-License-Identifier: LGPL-3.0-only
import type { ServerFrame } from "@otk/protocol";

export function hasSessionNativeWorkPatch(
  frame: ServerFrame,
  sessionID: string,
): boolean {
  return frame.t === "inbox.patch" &&
    frame.ops.some((op) =>
      op.op === "entity.upsert" && op.value.kind === "session" &&
      op.value.id === sessionID && op.value.evidence?.work === true &&
      op.value.evidence.nativeRun === true
    );
}
