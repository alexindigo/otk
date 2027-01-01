// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DeliveryEvidence,
  MessageID,
  TurnCapability,
  TurnID,
} from "@otk/adapter";
import { parseJsonRecord } from "@otk/json";
import { number, type Row } from "./http.ts";

export type Outcome = "completed" | "interrupted" | "failed";
export type TurnAdmission = Awaited<ReturnType<TurnCapability["send"]>> & {
  readonly turnID: TurnID;
  readonly messageID: MessageID;
};
type Status = DeliveryEvidence["status"];

/** An admitted input and how far it got. */
export interface Delivery {
  readonly admission: TurnAdmission;
  readonly status: Status;
}

/** An input found natively: still in the inbox, or delivered to the agent. */
export interface NativeInput {
  readonly messageID: MessageID;
  readonly delivered: boolean;
  readonly createdAt?: number;
  /** No later user message follows it. */
  readonly newest: boolean;
}

export function deliveryEvidence(
  { admission: { turnID, messageID }, status }: Delivery,
): DeliveryEvidence {
  return { status, turnID, messageID };
}

/** `DeliveryEvidence` has no interrupted status; `turn.ended` carries it. */
export function endedStatus(outcome: Outcome): Status {
  return outcome === "completed" ? "completed" : "failed";
}

function nativeOutcome(value: unknown): Outcome | undefined {
  switch (value) {
    case "succeeded":
      return "completed";
    case "failed":
    case "interrupted":
      return value;
  }
}

/**
 * How far a delivered input got, from the session's record of its last run.
 * That record belongs to the newest input; an older one was admitted, but how
 * it ended is not known.
 */
export function deliveredProgress(
  session: Row,
  { createdAt, newest }: Pick<NativeInput, "createdAt" | "newest">,
): { readonly status: Status; readonly outcome?: Outcome } {
  if (createdAt === undefined) return { status: "unknown" };
  const time = parseJsonRecord(session.time);
  const idle = number(time.idle);
  const settled = idle !== undefined && idle >= createdAt &&
    idle >= (number(time.busy) ?? idle);
  if (!settled) return { status: newest ? "running" : "unknown" };
  const outcome = nativeOutcome(session.outcome);
  return {
    outcome,
    status: newest && outcome ? endedStatus(outcome) : "unknown",
  };
}
