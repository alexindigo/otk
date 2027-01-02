// SPDX-License-Identifier: LGPL-3.0-only
/** One prompt's bubble, derived from its single owner: the browser's unsent
 * intent before the ledger acknowledges it, the ledger record after. The
 * label and every action come from here, so no surface can disagree. */
import {
  ledgerLabel,
  type LedgerState,
  type OutboxItem,
  type UserMessage,
} from "@otk/protocol";
import type { LocalPromptRecord } from "./prompt-record.ts";

export interface PromptAction {
  readonly enabled: boolean;
  /** Why the action cannot run now; present exactly when disabled. */
  readonly reason?: string;
  readonly label: string;
}
export type PromptActionKey =
  | "copy"
  | "recall"
  | "revert"
  | "checkSend"
  | "recoverDraft"
  | "sendAgain"
  | "sendAnyway";
export type PromptActions = Readonly<Record<PromptActionKey, PromptAction>>;

export interface PromptViewSource {
  origin?: UserMessage["origin"];
  /** The browser's own unacknowledged intent, if the ledger lacks it. */
  local?: Pick<LocalPromptRecord, "phase" | "reason">;
  ledger?: OutboxItem;
  /** The prompt's own text, the same text the bubble shows. */
  text: string;
  /** A Recall, check or consent for this prompt is in flight. */
  acting?: boolean;
  /** The adapter can cancel an exact native pending input (V2). */
  nativeRecall?: boolean;
  /** A prompt OTK does not hold is still pending in native's inbox. */
  nativePending?: boolean;
  /** True when the session is currently idle. */
  sessionIdle?: boolean;
  /** Live native inbox metadata observed on the transcript message. */
  nativeInbox?: UserMessage["inbox"];
}

export interface PromptView {
  origin?: string;
  label?: string;
  /** The delivery state in words, for the bubble's accessible description,
   * also when no label is shown. */
  description?: string;
  /** In-flight work the user is waiting on: show the activity indicator. */
  unsettled: boolean;
  /** The prompt waits for its turn (held by OTK or in opencode's queue). */
  waiting?: true;
  /** The prompt sits in native's inbox while the session is idle (no spinner). */
  paused?: true;
  /** The bubble's notice line for a state that needs a choice. */
  notice?: string;
  sendState?: "pending" | "failed";
  actions: PromptActions;
}

/** Uncommitted paint follows the prompt's existing delivery projection (D116). */
export function isUncommittedPromptView(view: PromptView | undefined): boolean {
  return !!view &&
    (view.unsettled || !!view.waiting || view.sendState !== undefined);
}

/** Custody persists while paused or failed; only actual delivery animates. */
export function isAnimatingPromptView(view: PromptView | undefined): boolean {
  return !!view && (view.unsettled || !!view.waiting && !view.paused);
}

const on = (label: string): PromptAction => ({ enabled: true, label });
const off = (label: string, reason: string): PromptAction => ({
  enabled: false,
  label,
  reason,
});

/** Held by OTK or queued in native: the prompt has not started. Handing it
 * over is in-flight work, and Started or a failure are not waits. */
export function waitsForTurn(state: LedgerState): boolean {
  return state.phase === "admitted" || state.phase === "waiting" ||
    state.phase === "accepted";
}

/** Why Recall cannot take this record back now. */
export function recallLimit(
  state: LedgerState,
  nativeRecall = false,
): string | undefined {
  switch (state.phase) {
    case "admitted":
    case "waiting":
      return;
    case "handed":
      return state.evidence === "in-flight"
        ? undefined
        : nativeRecall
        ? "Handing to opencode; Recall is available once it is queued"
        : "opencode 1.x can't take back a prompt once it is handed over";
    case "accepted":
      return nativeRecall && state.evidence === "native-inbox"
        ? undefined
        : "opencode 1.x can't take back a prompt once it is handed over";
    case "unknown":
      return "Delivery is not confirmed; check it or recover the draft";
    case "settled":
      return state.result === "failed" ? undefined : "Already sent";
    case "started":
      return "Already started";
    case "withdrawn":
      return "Already back in the composer";
  }
}

/** Axiom 4: a bubble names its delivery only while that needs the person's
 * attention. Once the prompt started (or finished, or came back), no label:
 * the state stays in the record and the accessible description. */
export function deliveryLabel(
  state: LedgerState,
  intent: "queue" | "steer" = "queue",
  options?: { idle?: boolean },
): string | undefined {
  if (
    state.phase === "started" || state.phase === "withdrawn" ||
    state.phase === "settled" && state.result === "ok"
  ) return;
  return ledgerLabel(state, intent, options);
}

/** Delivery paint ends when the ledger says the prompt started or came back. */
function ledgerSendState(state: LedgerState): "pending" | "failed" | undefined {
  switch (state.phase) {
    case "unknown":
      return "failed";
    case "settled":
      return state.result === "failed" ? "failed" : undefined;
    case "started":
    case "withdrawn":
      return undefined;
    case "admitted":
    case "waiting":
    case "handed":
    case "accepted":
      return "pending";
  }
}

function ledgerView(source: PromptViewSource, item: OutboxItem): PromptView {
  const { state } = item;
  const acting = !!source.acting;
  const failed = state.phase === "settled" && state.result === "failed";
  const consent = state.phase === "waiting" && state.reason === "consent";
  // Input coming back to the composer reads as Edit (packet 1 addendum 2).
  const editLike = failed || consent;
  // The ledger says what it would accept; the limit only explains a refusal.
  const recall = acting
    ? off(editLike ? "Edit" : "Recall", "Already in progress")
    : item.recallable
    ? on(editLike ? "Edit" : "Recall")
    : off(
      "Recall",
      recallLimit(state, source.nativeRecall) ?? "Not available now",
    );
  // D116: Edit moves a definitively refused record back to draft. Recover
  // draft remains a separate affordance while native delivery is unknown.
  const recover = state.phase === "unknown" && !acting && !item.resentAs;
  const notice = failed
    ? `Not sent: ${state.reason}`
    : consent
    ? ledgerLabel(state)
    : state.phase === "unknown"
    ? item.resentAs
      ? "Sent again as a new prompt"
      : item.resendable
      ? `${
        ledgerLabel(state)
      }. Sending again may create a duplicate if the first copy still arrives.`
      : ledgerLabel(state)
    : undefined;
  const idle = source.sessionIdle ?? !!item.sessionIdle;
  const effectiveIntent = source.nativeInbox?.delivery ?? item.intent;
  const paused = idle && state.phase === "accepted" &&
    state.evidence === "native-inbox";
  return {
    label: acting && !consent
      ? "Recalling"
      : notice
      ? undefined
      : deliveryLabel(state, effectiveIntent, { idle }),
    description: ledgerLabel(state, effectiveIntent, { idle }),
    unsettled: acting || state.phase === "handed",
    ...(waitsForTurn(state) && !acting && !notice ? { waiting: true } : {}),
    ...(paused && !acting && !notice ? { paused: true as const } : {}),
    ...(notice ? { notice } : {}),
    sendState: ledgerSendState(state),
    actions: {
      copy: copy(source.text),
      recall,
      revert: state.phase === "started"
        ? on("Revert from here")
        : off("Revert", "This prompt is not in the conversation yet"),
      checkSend: item.checkable && !acting
        ? on("Check send")
        : off("Check send", "Only an unconfirmed delivery can be checked"),
      recoverDraft: recover
        ? on("Recover draft")
        : off("Recover draft", "The prompt is not lost"),
      sendAgain: item.resendable && !acting && !item.resentAs
        ? on("Send again")
        : off(
          "Send again",
          "Only a prompt opencode 1.x lost can be sent again",
        ),
      sendAnyway: consent && item.consentBoundary && !acting
        ? on("Send anyway")
        : off("Send anyway", "No saved conversation is at risk"),
    },
  };
}

function copy(text: string): PromptAction {
  return text ? on("Copy prompt") : off("Copy prompt", "Nothing to copy");
}

/** The bubble for one prompt. A prompt already in native history (neither
 * local nor in the ledger) only offers its history actions. */
export function promptView(source: PromptViewSource): PromptView {
  const origin = source.ledger?.origin ?? source.origin;
  return {
    ...promptDeliveryView(source),
    ...(typeof origin === "object" ? { origin: origin.label } : {}),
  };
}

function promptDeliveryView(source: PromptViewSource): PromptView {
  const local = source.local;
  // This tab's own unacknowledged Send or Recall is in flight: its record
  // speaks until the ledger's answer arrives.
  if (
    source.ledger && local?.phase !== "recalling" &&
    (local?.phase !== "sending" || source.ledger.recallable === true)
  ) return ledgerView(source, source.ledger);
  const idle = off("Check send", "Only an unconfirmed delivery can be checked");
  const none = {
    checkSend: idle,
    recoverDraft: off("Recover draft", "The prompt is not lost"),
    sendAnyway: off("Send anyway", "No saved conversation is at risk"),
  };
  if (local?.phase === "recalling") {
    return {
      label: "Recalling",
      unsettled: true,
      sendState: "pending",
      actions: {
        copy: copy(source.text),
        recall: off("Recall", "Already in progress"),
        revert: off("Revert", "This prompt is not in the conversation yet"),
        sendAgain: off("Send again", "The prompt is being recalled"),
        ...none,
      },
    };
  }
  if (local?.phase === "not-sent") {
    return {
      notice: local.reason
        ? `Not sent: ${local.reason}`
        : "Not sent: this prompt did not reach OTK",
      unsettled: false,
      sendState: "failed",
      actions: {
        copy: copy(source.text),
        recall: on("Edit"),
        revert: off("Revert", "This prompt is not in the conversation yet"),
        sendAgain: !local.reason && !source.acting
          ? on("Send again")
          : off("Send again", local.reason ?? "Already in progress"),
        ...none,
      },
    };
  }
  if (local?.phase === "sending") {
    return {
      label: "Sending to OTK",
      unsettled: true,
      sendState: "pending",
      actions: {
        copy: copy(source.text),
        recall: source.acting
          ? off("Recall", "Already in progress")
          : on("Recall"),
        revert: off("Revert", "This prompt is not in the conversation yet"),
        sendAgain: off("Send again", "The prompt is still being sent"),
        ...none,
      },
    };
  }
  if (source.nativePending) {
    const idle = !!source.sessionIdle;
    const intent = source.nativeInbox?.delivery ?? "queue";
    return {
      label: ledgerLabel(
        { phase: "accepted", evidence: "native-inbox" },
        intent,
        { idle },
      ),
      unsettled: false,
      waiting: true,
      ...(idle ? { paused: true as const } : {}),
      sendState: "pending",
      actions: {
        copy: copy(source.text),
        recall: off("Recall", "This prompt was not sent through OTK"),
        revert: off("Revert", "This prompt is not in the conversation yet"),
        sendAgain: off("Send again", "The prompt is queued in opencode"),
        ...none,
      },
    };
  }
  return {
    unsettled: false,
    actions: {
      copy: copy(source.text),
      recall: off("Recall", "Already started"),
      revert: on("Revert from here"),
      sendAgain: off("Send again", "The prompt was delivered"),
      ...none,
    },
  };
}
