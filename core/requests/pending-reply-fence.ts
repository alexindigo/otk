// SPDX-License-Identifier: LGPL-3.0-only
import type { PendingReplyCustody } from "@otk/protocol";
import type { RequestRecord } from "@otk/store";
import { ExecutionFailure } from "./failures.ts";
import { encodeReceiptFields } from "./local-completion.ts";

/** Only the exact unclaimed custody receipt can cross the restart fence. */
export function claimPendingReply(
  record: Readonly<
    Pick<
      RequestRecord,
      | "execution"
      | "method"
      | "scope_instance"
      | "scope_session"
      | "receipt_kind"
      | "receipt_json"
      | "dispatched_at"
    >
  >,
  witness: PendingReplyCustody,
  ownerRun: string,
  now: number,
): Pick<
  RequestRecord,
  "receipt_kind" | "receipt_json" | "dispatched_at" | "owner_run"
> {
  const original = encodeReceiptFields({
    kind: "pending-reply-custody",
    value: witness,
  });
  if (
    witness.resend || record.execution !== "native" ||
    record.method !== witness.method ||
    record.scope_instance !== witness.instance ||
    record.scope_session !== witness.identity.sessionID ||
    record.receipt_kind !== original.receipt_kind ||
    record.receipt_json !== original.receipt_json
  ) throw new ExecutionFailure({ code: "request.policy", retry: "none" });
  return {
    ...encodeReceiptFields({
      kind: "pending-reply-custody",
      value: { ...witness, resend: true },
    }),
    dispatched_at: record.dispatched_at ?? now,
    owner_run: ownerRun,
  };
}
