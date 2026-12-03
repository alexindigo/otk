// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptReceipt } from "@otk/protocol";
import type { RequestRecord } from "@otk/store";
import { ExecutionFailure } from "../requests/failures.ts";
import type { RequestExecution, RequestRecovery } from "../requests/types.ts";
import type { RpcContext } from "../ws/registry.ts";
import { recoveryTarget } from "./session-capability.ts";
import { sentPromptReceipt } from "./session-receipts.ts";

/** Recover an interrupted send from positive evidence only. Never call prompt. */
export async function recoverPrompt(
  ctx: RpcContext,
  record: Readonly<RequestRecord>,
  execution: RequestExecution,
): Promise<RequestRecovery<PromptReceipt | null>> {
  if (record.receipt_kind === sentPromptReceipt.kind) {
    return { state: "complete", result: sentPromptReceipt.restore(record) };
  }
  const sessionID = record.scope_session, messageID = record.scope_resource;
  if (sessionID && messageID) {
    try {
      const target = recoveryTarget(ctx, record);
      const owner = target.sessionAdmission?.instanceID;
      if (!record.scope_instance || record.scope_instance === owner) {
        const result = await target.harness.capabilities.prompt
          ?.findSubmission?.(
            sessionID,
            messageID,
            execution.signal,
          );
        if (result?.messageID === messageID) {
          return { state: "complete", result };
        }
      }
    } catch {
      execution.signal.throwIfAborted();
      // A failed lookup is not a negative delivery receipt.
    }
  }
  throw new ExecutionFailure({
    code: "native.unknown",
    retry: "none",
    facts: {
      outcome: "unknown",
      reason:
        "Could not confirm whether the prompt was sent. It was not resent.",
    },
  });
}
