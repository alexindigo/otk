// SPDX-License-Identifier: LGPL-3.0-only
import { isCancellation, type PublicFailure, randomID } from "@otk/protocol";
import { type Feedback, FeedbackFailure, RequestFailure } from "./failures.ts";
import { presentFailure } from "./failure-features.ts";

/** A send's notice: Stop's recovered prompts and their secondary action. */
export type SendNotice = Feedback & { secondaryAction?: Feedback["action"] };

/** Native admission, refusal and observation never collapse into void success. */
export type SendOutcome =
  | { kind: "committed"; messageID: string }
  | { kind: "started"; messageID: string }
  | { kind: "canceled" }
  | {
    kind: "withdrawn";
    messageID: string;
    native: "withdrawn" | "absent";
    recall?: true;
  }
  /** Native accepted a send whose pending transcript entry carries its
   * identity. That entry owns commitment in place or its bounded observation
   * failure with Retry (2.39). */
  | { kind: "accepted"; messageID: string }
  | { kind: "refused"; reason: string; failure?: PublicFailure }
  | {
    kind: "failed";
    certainty: "definite" | "uncertain";
    reason: string;
    retry?(): void;
    failure?: PublicFailure;
    /** V2 checked the exact ID after handoff. Keep it until explicit recovery. */
    verifiedAbsent?: true;
  }
  | {
    kind: "unconfirmed";
    reason: string;
    failure?: PublicFailure;
    stop?: true;
  };

export function refusedSend(
  cause: unknown,
): Extract<SendOutcome, { kind: "refused" | "canceled" }> {
  if (isCancellation(cause)) return { kind: "canceled" };
  const failure = cause instanceof RequestFailure ? cause.failure : undefined;
  return {
    kind: "refused",
    reason: failure?.facts?.reason ??
      "The message could not be prepared for sending.",
    ...(failure ? { failure } : {}),
  };
}

/** Report non-success through the existing structured failure presenter. */
export function requireCommittedSend(outcome: SendOutcome): void {
  if (
    outcome.kind === "committed" || outcome.kind === "accepted" ||
    outcome.kind === "started" || outcome.kind === "withdrawn" ||
    outcome.kind === "canceled" ||
    outcome.kind === "unconfirmed" && outcome.stop
  ) return;
  const uncertain = outcome.kind === "unconfirmed" ||
    outcome.kind === "failed" && outcome.certainty === "uncertain";
  const feedback = presentFailure(
    outcome.failure ?? {
      code: `send.${outcome.kind}`,
      diagnosticID: randomID(),
      retry: "none",
      facts: {
        actionLabel: "Sending message",
        origin: "composer",
        ...(uncertain ? { outcome: "unknown" as const } : {}),
        reason: outcome.reason,
        recovery: uncertain
          ? "Check the session's latest messages before sending it again."
          : "The draft is retained. Resolve the stated reason before retrying.",
      },
    },
  );
  throw new FeedbackFailure({
    ...feedback,
    ...(outcome.kind === "failed" && outcome.retry &&
        !feedback.failure?.reference
      ? {
        action: {
          label: "Retry",
          description: "Failed send - try sending the retained draft again.",
          run: outcome.retry,
        },
      }
      : {}),
  });
}

/** Request failures that leave a held Send pending: its request window
 * expired, the server asked for the input again, or the outcome is unknown
 * or temporarily unavailable. */
const recoverableCodes = new Set(["request.expired", "request.input-required"]);

/** An authoritative, terminal refusal of a held Send, in plain words; or
 * nothing when the Send stays pending under its own identity (addendum 6).
 * Transport loss and anything without a structured verdict stay pending. */
export function terminalRefusal(cause: unknown): string | undefined {
  if (isCancellation(cause)) return "Sending was cancelled.";
  if (!(cause instanceof RequestFailure)) return;
  const failure = cause.failure;
  if (
    recoverableCodes.has(failure.code) || failure.retry === "same-intent" ||
    failure.facts?.outcome === "unknown" ||
    failure.facts?.outcome === "unavailable"
  ) return;
  return failure.facts?.reason?.trim() || "OTK refused this message.";
}

const unprovenEarlierSend =
  "OTK can't tell whether opencode received this earlier message. Edit to send it again.";

/** What restored storage evidence means for a Send this browser holds.
 * `current` defers to the ledger's own record. */
export function heldSendEvidence(
  evidence: import("@otk/protocol").StorageReconcileState | undefined,
  legacy: boolean,
  unattempted = false,
): "current" | true | "absent" | { notSent: string } {
  switch (evidence?.state) {
    case "current":
      return evidence.outbox?.state.phase === "withdrawn"
        ? { notSent: "Recalled before it was sent." }
        : "current";
    case "settled":
      return true;
    case "refused":
      return { notSent: "OTK refused this message." };
    default:
      // An older version's attempted send is never sent again, even when
      // native shows it absent: a request in flight could still land. Its
      // input stays here for Edit. One it never handed on, native does not
      // have, is held like any other Send.
      return legacy && !unattempted
        ? { notSent: unprovenEarlierSend }
        : "absent";
  }
}

/** Whether a failed live Send ends as Not sent, and why (addendum 6). After
 * the wire only a terminal refusal ends it. Before the wire a local
 * preparation error does (an attachment to attach again, browser storage),
 * unless the server is simply unreachable or the request layer gave no
 * terminal verdict: then the Send stays held for the pump. */
export function sendFailure(
  cause: unknown,
  dispatched: boolean,
  connected: boolean,
): string | undefined {
  const refusal = terminalRefusal(cause);
  if (refusal !== undefined) return refusal;
  if (dispatched || !connected || cause instanceof RequestFailure) return;
  return cause instanceof Error && cause.message.trim()
    ? cause.message
    : "This message could not be prepared to send.";
}

/** The wait before the pump retries a held Send again; a new welcome resets
 * it. */
export function retryDelay(attempts: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempts - 1));
}
