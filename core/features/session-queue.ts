// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import type {
  SessionQueueResumeOutcome,
  SessionQueueResumeResult,
} from "@otk/protocol";
import type { RpcRegistry } from "../ws/registry.ts";
import { object, sessionID } from "../ws/params.ts";
import { metadataReceipt, nativeExecution } from "../requests/policies.ts";
import { capability, sessionEffect } from "./session-capability.ts";

const RESUME_OUTCOMES = new Set<SessionQueueResumeOutcome>([
  "resumed",
  "already-running",
  "empty",
  "unknown",
]);

export function parseSessionQueueResumed(
  value: unknown,
): SessionQueueResumeResult {
  const row = object(value);
  if (
    typeof row.outcome !== "string" ||
    !RESUME_OUTCOMES.has(row.outcome as SessionQueueResumeOutcome)
  ) {
    throw new TypeError("Invalid session queue resume receipt");
  }
  return { outcome: row.outcome as SessionQueueResumeOutcome };
}

export const sessionQueueResumedReceipt = metadataReceipt(
  "session-queue-resumed",
  parseSessionQueueResumed,
);

export function register(rpc: RpcRegistry, standalone?: Harness): void {
  if (standalone && !standalone.capabilities.sessionQueue) return;
  rpc.register("session.resumeQueue", {
    legacyCapability: "sessionQueue",
    execution: nativeExecution(
      (id: string) => ({ sessionID: id }),
      sessionQueueResumedReceipt,
    ),
    params: (p) => sessionID(p)!,
    handler: (ctx, id) => {
      const target = ctx.sessionTarget(id);
      const queue = capability(target, "sessionQueue");
      return sessionEffect(
        ctx,
        target,
        id,
        (operation) => queue.resumeQueue(id, operation),
        sessionQueueResumedReceipt,
      );
    },
  });
}
