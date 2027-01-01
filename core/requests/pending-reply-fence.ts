// SPDX-License-Identifier: LGPL-3.0-only
import {
  canonicalRequest,
  type PendingReplyCustody,
  type ReceiptData,
} from "@otk/protocol";
import type { RequestRecord } from "@otk/store";
import { ExecutionFailure } from "./failures.ts";

function encodeReceiptFields(
  receipt: ReceiptData,
): Pick<RequestRecord, "receipt_kind" | "receipt_json"> {
  const encoded: { kind: string; value: unknown } = receipt;
  return {
    receipt_kind: encoded.kind,
    receipt_json: canonicalRequest(encoded.value),
  };
}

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

/** Reconcile unknown post-dispatch outcomes on initial execution, or once
 * immediately after a custody receipt crosses its one-shot replay fence. */
export function shouldReconcileUnknownEffect(input: {
  dispatched: boolean;
  recover: boolean;
  replayed: boolean;
  reconcileUnknown: boolean;
  hasCustody: boolean;
  recoversOnStart: boolean;
  isUnknownOutcome: boolean;
}): boolean {
  return input.dispatched &&
    (!input.recover || input.replayed) &&
    input.reconcileUnknown &&
    (!input.hasCustody || input.recoversOnStart) &&
    input.isUnknownOutcome;
}
