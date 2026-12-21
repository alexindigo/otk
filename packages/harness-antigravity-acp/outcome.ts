// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionFailureFact } from "@otk/contract";

export type TurnFailure = { kind: string; message: string; status?: number };

const quotaFailure: TurnFailure = {
  kind: "quota",
  message: "Antigravity refused the turn because quota is exhausted.",
  status: 429,
};

export function turnFailure(
  stopReason: string | undefined,
  lastText: string | undefined,
): TurnFailure | undefined {
  if (stopReason === "refusal") return quotaFailure;
  if (stopReason !== "end_turn" || !lastText) return;
  if (
    /^QUOTA_EXHAUSTED\b/.test(lastText) ||
    /^Error:\s*(?:QUOTA_EXHAUSTED|Quota exhausted)\b/i.test(lastText)
  ) return quotaFailure;
  if (/^Antigravity (?:error|request failed):/i.test(lastText)) {
    return {
      kind: "native",
      message: "Antigravity reported a request failure.",
    };
  }
}

export function nextRevision(last: number, now: number): number {
  return Math.max(now, last + 1);
}

export function failureState(
  revision: number,
  failure?: TurnFailure,
): SessionFailureFact {
  return {
    revision,
    observations: failure
      ? [{
        id: `acp:failure:${revision}`,
        source: "event",
        message: failure.message,
        kind: failure.kind,
        ...(failure.status !== undefined ? { status: failure.status } : {}),
      }]
      : [],
  };
}
