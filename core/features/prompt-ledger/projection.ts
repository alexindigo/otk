// SPDX-License-Identifier: LGPL-3.0-only
/** The ledger's records as the browser reads them. The state is the fact; the
 * flags are what the ledger would accept now. */
import {
  ledgerLocal,
  type LedgerSelection,
  type LedgerState,
  type OutboxItem,
  type OutboxPrompt,
  type OutboxStatus,
  type PromptDeliveryCapability,
} from "@otk/protocol";
import type { LedgerRow } from "@otk/store";

export const stoppedBeforeStart = "Stopped before it started.";
export const nativePromptAbsent =
  "The prompt was not found in the native session.";

type Row = LedgerRow<LedgerState>;
export function isNonHumanPrompt(
  row: Pick<Row, "automation" | "origin">,
): boolean {
  return !!row.automation || row.origin !== undefined;
}
/** Session facts the affordances depend on, sampled by the ledger. */
export interface ProjectionFacts {
  idle: boolean;
  checkable: boolean;
  delivery: PromptDeliveryCapability;
}

/** Whether native custody can be cancelled by exact message ID before promotion
 * (applies to both human and automation prompts on native-pending adapters). */
export function ledgerNativeCancellable(
  state: LedgerState,
  delivery: Pick<PromptDeliveryCapability, "recall">,
): boolean {
  return state.phase === "accepted" && state.evidence === "native-inbox" &&
    delivery.recall === "native-pending";
}

/** Recall takes a record back: OTK's own copy before handoff, input after a
 * definite failure, a V1 handoff an idle history proved never landed, or a
 * native pending item where the adapter can cancel it. */
export function ledgerRecallable(
  state: LedgerState,
  facts: { idle: boolean; delivery: Pick<PromptDeliveryCapability, "recall"> },
): boolean {
  return ledgerLocal(state) ||
    state.phase === "handed" && state.evidence === "in-flight" ||
    state.phase === "settled" && state.result === "failed" ||
    state.phase === "unknown" && state.evidence === "not-in-history" &&
      facts.idle ||
    ledgerNativeCancellable(state, facts.delivery);
}

/** Exact native verification can resolve an uncertain handoff or reconcile
 * an accepted native-inbox record whose native entry may have been removed. */
export function ledgerCheckable(
  state: LedgerState,
  facts: Pick<ProjectionFacts, "checkable">,
): boolean {
  return facts.checkable && (
    state.phase === "unknown" ||
    state.phase === "accepted" && state.evidence === "native-inbox"
  );
}

/** Send again (decision 3) only where delivery stays unknown without an exact
 * native check, at a qualified idle, and only once. */
export function ledgerResendable(
  state: LedgerState,
  facts: Pick<ProjectionFacts, "idle" | "checkable">,
  resentAs: string | undefined,
): boolean {
  return state.phase === "unknown" && state.evidence === "not-in-history" &&
    facts.idle && !facts.checkable && !resentAs;
}

/** True when a record sits in native's inbox while the session is idle. */
export function ledgerNativeInboxIdle(
  state: LedgerState,
  facts: Pick<ProjectionFacts, "idle">,
): boolean {
  return facts.idle && state.phase === "accepted" &&
    state.evidence === "native-inbox";
}

/** D119: a command whose adapter cannot keep its message ID, or a shell
 * command native records as its own activity, has native's record as its
 * bubble once it is handed over. Before that, and after a failure or an
 * interrupted handoff, the record's own bubble speaks. */
export function nativeBubble(
  row: Pick<Row, "kind" | "state">,
  delivery: Pick<PromptDeliveryCapability, "commandIdentity" | "shellPrompt">,
): boolean {
  const { phase } = row.state;
  const native = row.kind === "command" && !delivery.commandIdentity ||
    row.kind === "shell" && !delivery.shellPrompt;
  return native &&
    (phase === "handed" || phase === "accepted" || phase === "started" ||
      phase === "settled" && row.state.result === "ok");
}

export function ledgerItem(
  row: Row,
  parts: OutboxPrompt["parts"],
  facts: ProjectionFacts,
  resentAs?: string,
  selection?: LedgerSelection,
): OutboxItem {
  return {
    messageID: row.messageID,
    createdAt: row.createdAt,
    intent: row.intent,
    ...(row.origin ? { origin: row.origin } : {}),
    ...(row.kind === "prompt" ? {} : { kind: row.kind }),
    state: row.state,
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
    ...(!isNonHumanPrompt(row) && ledgerRecallable(row.state, facts)
      ? { recallable: true }
      : {}),
    ...(ledgerCheckable(row.state, facts) ? { checkable: true } : {}),
    ...(!isNonHumanPrompt(row) && ledgerResendable(row.state, facts, resentAs)
      ? { resendable: true }
      : {}),
    ...(row.blockedBoundary ? { consentBoundary: row.blockedBoundary } : {}),
    ...(row.linkedTo ? { linkedTo: row.linkedTo } : {}),
    ...(resentAs ? { resentAs } : {}),
    ...(nativeBubble(row, facts.delivery) ? { nativeBubble: true } : {}),
    ...(ledgerNativeInboxIdle(row.state, facts)
      ? { sessionIdle: true as const }
      : {}),
    ...(selection ? { selection } : {}),
  };
}

export function ledgerStatus(
  row: Row,
  item: OutboxItem | undefined,
): OutboxStatus {
  return {
    state: row.state,
    ...(row.state.phase === "withdrawn"
      ? { afterRecall: row.fingerprint }
      : {}),
    ...(item ? { item } : {}),
  };
}
