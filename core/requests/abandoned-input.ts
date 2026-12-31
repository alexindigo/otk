// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestRecord } from "@otk/store";
import { ExecutionFailure } from "./failures.ts";
import type { RpcExecutionPolicy } from "./types.ts";

export type AbandonedInputReason = "expired" | "superseded";

export interface InputWaitCandidate {
  readonly record: Readonly<RequestRecord>;
  readonly policy: Pick<RpcExecutionPolicy<never, unknown>, "recoverOnStart">;
  readonly prepared?: unknown;
  readonly work?: unknown;
  readonly restarted?: true;
}

const TERMINAL_STATES = new Set<RequestRecord["state"]>([
  "succeeded",
  "failed",
  "released",
]);

/** True when an active receipt has never been dispatched, holds no server-side
 * input or running job, and has no autonomous startup custody recovery. */
export function isUndispatchedInputWait(
  candidate: InputWaitCandidate,
  storagePending = false,
): boolean {
  const { record, policy, prepared, work } = candidate;
  return !TERMINAL_STATES.has(record.state) &&
    record.dispatched_at === null &&
    prepared === undefined &&
    work === undefined &&
    !storagePending &&
    !policy.recoverOnStart?.(record);
}

/** True when the receipt's admission window or retention horizon has elapsed. */
export function isAbandonedWindowExpired(
  record: Readonly<RequestRecord>,
  window: { readonly expires_at: number } | undefined,
  now: number,
): boolean {
  return !window || window.expires_at <= now || record.retention_until <= now;
}

/** True when a newly admitted post-restart target-ordered write may supersede
 * an older pre-restart undispatched receipt that is still waiting for input. */
export function canSupersedeRestartedInputWait(
  prior: InputWaitCandidate,
  storagePending = false,
): boolean {
  return prior.restarted === true &&
    isUndispatchedInputWait(prior, storagePending);
}

/** Explicit terminal failure carrying a durable no-effect proof for an
 * undispatched receipt that was never supplied its input. */
export function abandonedInputFailure(
  reason: AbandonedInputReason,
): ExecutionFailure {
  if (reason === "superseded") {
    return new ExecutionFailure({
      code: "request.superseded",
      retry: "none",
      facts: {
        outcome: "rejected",
        reason: "A newer change superseded this action before it took effect.",
      },
    });
  }
  return new ExecutionFailure({
    code: "request.expired",
    retry: "none",
    facts: {
      outcome: "rejected",
      reason: "Request window expired before the input was supplied.",
      recovery:
        "This action did not take effect. Try it again if you still want it.",
    },
  });
}
