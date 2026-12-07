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
