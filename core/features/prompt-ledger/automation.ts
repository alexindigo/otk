// SPDX-License-Identifier: LGPL-3.0-only
import { createHash } from "node:crypto";
import {
  canonicalRequest,
  type ContentSession,
  type EntityState,
  type IndexMetadata,
  type LedgerState,
  type OutboxPrompt,
  type PluginPromptOrigin,
  type PromptSelection,
} from "@otk/protocol";
import type { LedgerRow, PluginPromptAutomation } from "@otk/store";

export interface PluginPrompt {
  sessionID: string;
  /** Minted by the trusted host with ascendingID("msg"), never by the Worker. */
  messageID: string;
  text: string;
  /** Native current selection, resolved before the synchronous write. */
  selection: PromptSelection;
  origin: PluginPromptOrigin;
  automation: PluginPromptAutomation;
}
export interface AutomationSnapshot {
  entity: EntityState;
  session: Pick<ContentSession, "id" | "archived" | "parentID" | "revert">;
}
export interface AutomationSettlement {
  source: PluginPromptAutomation["source"];
  pluginId: string;
  sessionID: string;
  occurrenceKey: string;
  messageID: string;
  state: "delivered" | "unknown" | "withdrawn" | "failed";
  at: number;
}
export interface AutomationHooks {
  /** The composed host owns approval/override and live-Worker authorization. */
  policyRevision?(
    source: PluginPromptAutomation["source"],
    pluginId: string,
  ): number | undefined;
  /** Synchronous current authoritative evidence, never a Worker call. */
  snapshot(sessionID: string): AutomationSnapshot | undefined;
  onAutomationSettled?(event: AutomationSettlement): void;
}
export type PluginPromptAdmission =
  | { ok: true; messageID: string; state: LedgerState }
  | { ok: false; code: "selection-unknown" | "rejected"; message: string };

/** Reuse the native canonical input and SHA-256, with no async SQLite escape. */
export function pluginPromptPayload(
  input: PluginPrompt,
): { payload: string; fingerprint: string } {
  const prompt: OutboxPrompt = {
    sessionID: input.sessionID,
    messageID: input.messageID,
    mode: "normal",
    delivery: "queue",
    parts: [{ kind: "text", text: input.text }],
    ...(input.selection.agent ? { agent: input.selection.agent } : {}),
    ...(input.selection.model ? { model: input.selection.model } : {}),
    ...(input.selection.variant ? { variant: input.selection.variant } : {}),
    selectionEdits: [],
  };
  const payload = canonicalRequest(prompt);
  return {
    payload,
    fingerprint: createHash("sha256").update(payload).digest("hex"),
  };
}

export function activeAutomationCompetitor(state: LedgerState): boolean {
  return state.phase === "admitted" || state.phase === "waiting" ||
    state.phase === "handed" || state.phase === "accepted";
}

/** Initial eligibility uses settlement; final fencing deliberately does not.
 * V1's own submitted continuation is exactly messageID; V2 only drops its
 * completion proof. Neither may veto itself, but unrelated work always does. */
export function automationEvidenceValid(
  snapshot: AutomationSnapshot | undefined,
  metadata: IndexMetadata | undefined,
  terminal: number,
  ownMessageID?: string,
): boolean {
  if (
    !snapshot || !metadata || metadata.deleted || metadata.archived ||
    metadata.parentID || metadata.activityAuthority === "stale" ||
    metadata.status !== "idle" ||
    metadata.activity?.terminal !== undefined &&
      metadata.activity.terminal !== terminal ||
    metadata.attention.permissions > 0 || metadata.attention.questions > 0 ||
    metadata.attention.childPermissions > 0 ||
    metadata.attention.childQuestions > 0
  ) return false;
  const { session, entity } = snapshot;
  const evidence = entity.evidence;
  if (
    session.id !== metadata.id || entity.id !== metadata.id ||
    entity.kind !== "session" ||
    session.archived || session.parentID || session.revert !== undefined ||
    entity.terminal !== terminal || !evidence ||
    evidence.nativePendingPermissions !== 0 || evidence.questions !== 0 ||
    evidence.permissionSlotHeld ||
    evidence.descendants.activeWork !== 0 ||
    evidence.descendants.pendingInputs !== 0
  ) return false;
  if (!ownMessageID) {
    return !evidence.work && evidence.settlement?.live === true &&
      evidence.settlement.id === terminal &&
      evidence.settlement.outcome === "succeeded";
  }
  return !evidence.nativeRun &&
    (!evidence.work || !!evidence.workIDs?.length &&
        evidence.workIDs.every((id) => id === ownMessageID));
}

export function automationSettlementState(
  state: LedgerState,
): AutomationSettlement["state"] | undefined {
  switch (state.phase) {
    case "accepted":
    case "started":
      return "delivered";
    case "handed":
      return state.evidence === "acknowledged" ? "delivered" : undefined;
    case "withdrawn":
    case "unknown":
      return state.phase;
    case "settled":
      return state.result === "failed" ? "failed" : "delivered";
  }
}

export function nonHumanReleasesPayload(state: LedgerState): boolean {
  return state.phase === "unknown" || state.phase === "withdrawn" ||
    state.phase === "settled" && state.result === "failed";
}
export const automationReleasesPayload = nonHumanReleasesPayload;

/** No metadata is ever mixed into the native payload. */
export function automationMatches(
  row: LedgerRow,
  filter: Partial<
    Pick<PluginPromptAutomation, "source" | "pluginId" | "controlId">
  >,
): boolean {
  return !!row.automation &&
    Object.entries(filter).every(([key, value]) =>
      row.automation![key as keyof PluginPromptAutomation] === value
    );
}
