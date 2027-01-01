// SPDX-License-Identifier: LGPL-3.0-only
/** The Prompt Ledger's state model: the one owner of a prompt after Send.
 * Every non-terminal state carries its reason or evidence, so a bare
 * "Queued" cannot be represented. Facts move a record forward; nothing else. */

/** Why OTK is holding a prompt it already has. */
export type WaitReason =
  | "disconnected"
  | "session-unavailable"
  | "activity-unknown"
  | "waiting-for-user"
  | "earlier-prompt"
  /** A shell command runs; native would not order input after it. */
  | "shell-running"
  | "current-reply"
  | "selection-change"
  | "branch-check"
  | "session-operation"
  | "consent";
/** Native inbox entries ahead of this prompt, by kind, never a prediction. */
export type AheadKind = "notification" | "prompt" | "control";
export type AdmissionEvidence = "native-inbox" | "native-history";
/** `adapter-completed`: the adapter ran the work but native gave it no
 * identity OTK can match (a command on opencode 2.x). */
export type StartEvidence =
  | "native-promotion"
  | "native-reply"
  | "adapter-completed";
export type UnknownEvidence =
  | "handoff-interrupted"
  | "no-receipt"
  | "not-in-history";
export type WithdrawnBy = "recall" | "discard" | "native-cancel" | "expired";

export type LedgerState =
  | { phase: "admitted" }
  | { phase: "waiting"; reason: WaitReason }
  | { phase: "handed"; evidence: "in-flight" | "acknowledged" }
  | {
    phase: "accepted";
    evidence: AdmissionEvidence;
    ahead?: readonly AheadKind[];
  }
  | { phase: "started"; evidence: StartEvidence | "before-upgrade" }
  | { phase: "settled"; result: "ok" | "failed"; reason: string }
  | { phase: "withdrawn"; by: WithdrawnBy }
  | { phase: "unknown"; evidence: UnknownEvidence };
export type LedgerPhase = LedgerState["phase"];

export type LedgerFact =
  /** The scheduler decided to keep holding, with the reason. */
  | { type: "hold"; reason: WaitReason }
  /** The scheduler began one adapter operation. */
  | { type: "handoff" }
  /** The adapter proved the operation did not reach native. */
  | { type: "deferred"; reason: WaitReason }
  /** The adapter acknowledged a launch that is not yet native admission. */
  | { type: "ack" }
  | {
    type: "admitted";
    evidence: AdmissionEvidence;
    ahead?: readonly AheadKind[];
  }
  | { type: "started"; evidence: StartEvidence }
  /** The operation may have crossed the native boundary. */
  | { type: "lost"; evidence: UnknownEvidence }
  /** A definite refusal before native admission, with the user-facing reason. */
  | { type: "refused"; reason: string }
  /** Exact native evidence proved an unstarted prompt is no longer in native. */
  | { type: "absent"; reason: string }
  | { type: "withdrawn"; by: WithdrawnBy }
  /** An explicit user consent released a consent hold. */
  | { type: "requeue" }
  /** Stop took the prompt back before it started: OTK's own copy, or a
   * native pending item the ledger has already cancelled. */
  | { type: "stopped"; reason: string };

/** Before handoff: OTK alone holds the prompt. */
export function ledgerLocal(state: LedgerState): boolean {
  return state.phase === "admitted" || state.phase === "waiting";
}

/** No further delivery facts change this record. */
export function ledgerFinal(state: LedgerState): boolean {
  return state.phase === "started" || state.phase === "withdrawn" ||
    state.phase === "settled" && state.result === "ok";
}

/** Native owns the prompt now: the browser's copy is settled. A withdrawn
 * record is final too, but its draft custody is still the user's. */
export function ledgerDelivered(state: LedgerState): boolean {
  return state.phase === "started" ||
    state.phase === "settled" && state.result === "ok";
}

/** The ledger keeps the payload: Copy, Recall and Recover draft use it. */
export function ledgerRetainsPayload(state: LedgerState): boolean {
  return !ledgerFinal(state);
}

/** Recover draft is offered when delivery definitely failed or is unknown. */
export function ledgerRecoverable(state: LedgerState): boolean {
  return state.phase === "unknown" ||
    state.phase === "settled" && state.result === "failed";
}

/** The one transition function. A fact that does not apply leaves the state
 * unchanged, so late or repeated facts never regress stronger evidence. */
export function ledgerTransition(
  state: LedgerState,
  fact: LedgerFact,
): LedgerState {
  if (ledgerFinal(state)) return state;
  const failed = state.phase === "settled";
  const local = ledgerLocal(state);
  switch (fact.type) {
    case "hold":
      return local ? { phase: "waiting", reason: fact.reason } : state;
    case "handoff":
      return local ? { phase: "handed", evidence: "in-flight" } : state;
    case "deferred":
      return state.phase === "handed" && state.evidence === "in-flight"
        ? { phase: "waiting", reason: fact.reason }
        : state;
    case "ack":
      return state.phase === "handed"
        ? { phase: "handed", evidence: "acknowledged" }
        : state;
    case "admitted":
      return state.phase === "handed" || state.phase === "unknown" ||
          state.phase === "accepted"
        ? {
          phase: "accepted",
          evidence: fact.evidence,
          ...(fact.ahead?.length ? { ahead: [...fact.ahead] } : {}),
        }
        : state;
    case "started":
      return local || failed
        ? state
        : { phase: "started", evidence: fact.evidence };
    case "lost":
      return state.phase === "handed" || state.phase === "unknown"
        ? { phase: "unknown", evidence: fact.evidence }
        : state;
    case "refused":
      return local || state.phase === "handed" || state.phase === "unknown"
        ? { phase: "settled", result: "failed", reason: fact.reason }
        : state;
    case "absent":
      return state.phase === "unknown" || state.phase === "accepted"
        ? { phase: "settled", result: "failed", reason: fact.reason }
        : state;
    case "withdrawn":
      return state.phase === "handed" ||
          state.phase === "accepted" && fact.by !== "native-cancel"
        ? state
        : { phase: "withdrawn", by: fact.by };
    case "requeue":
      return state.phase === "waiting" && state.reason === "consent"
        ? { phase: "admitted" }
        : state;
    case "stopped":
      return local || state.phase === "accepted" || state.phase === "unknown"
        ? { phase: "settled", result: "failed", reason: fact.reason }
        : state;
  }
}

const waitText: Record<WaitReason, string> = {
  disconnected: "Waiting for opencode to reconnect",
  "session-unavailable": "Waiting for this session to become available",
  "activity-unknown": "Waiting for this session's current status",
  "waiting-for-user": "Waiting for the pending question or permission",
  // Behind a handoff in flight, or behind an earlier prompt's own hold.
  "earlier-prompt": "Waiting for an earlier prompt",
  "shell-running": "Waiting for the shell command to finish",
  "current-reply":
    "Sends when the current reply finishes (opencode 1.x can't queue). Recall works until then.",
  "selection-change": "Waiting for a turn boundary to switch model or agent",
  "branch-check": "Checking the conversation branch",
  "session-operation": "Waiting for this session's current operation to finish",
  consent: "Earlier conversation not saved. Send anyway or Edit.",
};

const unknownText: Record<UnknownEvidence, string> = {
  "handoff-interrupted":
    "Delivery not confirmed: OTK restarted while handing it to opencode",
  "no-receipt": "Delivery not confirmed: opencode did not answer",
  "not-in-history": "Not found in opencode's history",
};

function aheadText(ahead: readonly AheadKind[] | undefined): string {
  const kinds = [
    ahead?.includes("notification") && "notifications",
    ahead?.includes("prompt") && "earlier prompts",
    ahead?.includes("control") && "other opencode work",
  ].filter(Boolean);
  return kinds.length ? ` behind ${kinds.join(" and ")}` : "";
}

/** The one wording table for a prompt's delivery state. Every non-final state
 * names its reason or evidence. */
export function ledgerLabel(
  state: LedgerState,
  intent: "queue" | "steer" = "queue",
  options?: { idle?: boolean },
): string | undefined {
  switch (state.phase) {
    case "admitted":
      return "Received by OTK";
    case "waiting":
      return waitText[state.reason];
    case "handed":
      return state.evidence === "in-flight"
        ? "Handing to opencode"
        : "Handed to opencode, waiting for it to record the prompt";
    case "accepted":
      if (state.evidence === "native-history") {
        return "Recorded by opencode, waiting for its reply to start";
      }
      if (options?.idle) {
        return `Queued while session is idle${aheadText(state.ahead)}`;
      }
      return intent === "steer"
        ? `Steering at the next step${aheadText(state.ahead)}`
        : `Waiting in opencode's queue${aheadText(state.ahead)}`;
    case "started":
      return "Started";
    case "settled":
      return state.result === "failed" ? state.reason : undefined;
    case "withdrawn":
      return undefined;
    case "unknown":
      return unknownText[state.evidence];
  }
}

/** Positions of an exact inbox item: entries the native runner promotes
 * before it. Steers ahead of a Queue item stay ahead even when enqueued
 * later. */
export function nativeAhead(
  items: readonly {
    id: string;
    kind: AheadKind;
    delivery?: "queue" | "steer";
  }[],
  messageID: string,
): readonly AheadKind[] | undefined {
  const index = items.findIndex((item) => item.id === messageID);
  if (index < 0) return;
  const self = items[index];
  return items.flatMap((item, position) =>
    position === index ||
      position > index &&
        !(self.delivery === "queue" && item.delivery === "steer")
      ? []
      : [item.kind]
  );
}
