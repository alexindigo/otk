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
  return classifyAntigravityFailureText(lastText);
}

/** Only native failure banners, not quoted errors inside ordinary prose. */
export function classifyAntigravityFailureText(
  text: string,
): TurnFailure | undefined {
  const lastText = text.trim();
  if (
    /^QUOTA_EXHAUSTED\b/.test(lastText) ||
    /^Error:\s*(?:QUOTA_EXHAUSTED|Quota exhausted)\b/i.test(lastText)
  ) return quotaFailure;
  if (
    /^(?:Antigravity (?:error|request failed):|(?:Error:\s*)?failed to construct [^:\n]+:)/i
      .test(lastText)
  ) {
    return {
      kind: "native",
      message: lastText.split("\n", 1)[0],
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
