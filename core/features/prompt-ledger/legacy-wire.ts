// SPDX-License-Identifier: LGPL-3.0-only
/** The ledger's records in the outbox wire vocabulary the browser still reads.
 * This is a projection only: the ledger state is the fact. */
import {
  ledgerLabel,
  ledgerLocal,
  type LedgerState,
  type OutboxFrame,
  type OutboxItem,
  type OutboxPrompt,
  type OutboxStatus,
  type PromptOutboxState,
} from "@otk/protocol";
import type { LedgerRow } from "@otk/store";

export const stoppedBeforeStart = "Stopped before it started.";
export const nativePromptAbsent =
  "The prompt was not found in the native session.";

type Row = LedgerRow<LedgerState>;
export interface LegacyView {
  idle: boolean;
  checkable: boolean;
}

/** The outbox state name for a ledger state. Native admission ended the old
 * outbox's job, so admitted-by-native records read as forwarded. */
export function legacyState(state: LedgerState): PromptOutboxState {
  switch (state.phase) {
    case "admitted":
      return "queued";
    case "waiting":
      return state.reason === "consent" ? "needs-consent" : "queued";
    case "handed":
      return "forwarding";
    case "unknown":
      return "uncertain";
    case "settled":
      return state.result === "failed" ? "rejected" : "forwarded";
    case "accepted":
    case "started":
      return "forwarded";
    case "withdrawn":
      return "recalled";
  }
}

/** Recall takes the ledger's own copy back: before handoff, after a definite
 * failure, or when an idle V1 history proves the handoff never landed. */
export function legacyRecallable(state: LedgerState, idle: boolean): boolean {
  return ledgerLocal(state) ||
    state.phase === "settled" && state.result === "failed" ||
    state.phase === "unknown" && state.evidence === "not-in-history" && idle;
}

export function legacyItem(
  row: Row,
  parts: OutboxPrompt["parts"],
  view: LegacyView,
): OutboxItem | undefined {
  const state = legacyState(row.state);
  if (state === "forwarded" || state === "recalled") return;
  const reason = row.state.phase === "admitted"
    ? undefined
    : ledgerLabel(row.state, row.intent);
  return {
    messageID: row.messageID,
    createdAt: row.createdAt,
    intent: row.intent,
    state,
    parts: parts.map((part) =>
      part.kind === "file" && part.source === "upload"
        ? {
          kind: "file",
          source: "queued-upload",
          name: part.name,
          mime: part.mime,
        }
        : part
    ),
    ...(reason ? { reason } : {}),
    ...(row.state.phase === "settled" && row.state.reason === nativePromptAbsent
      ? { recoverDraft: true }
      : {}),
    ...(state === "uncertain" && view.checkable ? { checkable: true } : {}),
    ...(row.blockedBoundary ? { consentBoundary: row.blockedBoundary } : {}),
    ...(row.state.phase === "unknown" &&
        row.state.evidence === "not-in-history" && view.idle
      ? { notConfirmed: true }
      : {}),
  };
}

export function legacyStatus(
  row: Row,
  parts: OutboxPrompt["parts"],
  view: LegacyView,
): OutboxStatus {
  const state = legacyState(row.state);
  if (state === "recalled") return { state, afterRecall: row.fingerprint };
  const item = row.payloadRef ? legacyItem(row, parts, view) : undefined;
  return item ? { state, item } : { state };
}

/** What the browser's outbox mirror retires when a record changes. */
export function legacySettled(
  messageID: string,
  previous: LedgerState,
  next: LedgerState,
): OutboxFrame["settled"] {
  const before = legacyState(previous), after = legacyState(next);
  if (before === after) return;
  return after === "forwarded" || after === "recalled"
    ? [{ messageID, state: after }]
    : undefined;
}
