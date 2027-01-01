// SPDX-License-Identifier: LGPL-3.0-only
import type { EntityState, TerminalOutcome } from "@otk/protocol";
import type { PluginSource } from "./manifest.ts";

export interface RunOccurrence {
  terminal: number;
  runID?: string;
  outcome: TerminalOutcome;
  at: number;
}
export interface OccurrenceFence {
  source: PluginSource;
  pluginId: string;
  controlId: string;
  controlRevision: number;
  policyRevision: number;
  sessionID: string;
  terminal: number;
  ownerGeneration: number;
}
export interface PromptResolution {
  sessionID: string;
  terminal: number;
  occurrenceKey: string;
  state: "delivered" | "unknown" | "withdrawn" | "failed";
  at: number;
}
export interface PendingPluginEffect {
  terminal: number;
  occurrenceKey: string;
  state: "admitted" | "delivered" | "unknown" | "withdrawn" | "failed";
  proposedAt: number;
  settledAt?: number;
}

/** A shell-only terminal without an execution outcome is not a run end. */
export function liveRunEnded(value: EntityState): value is EntityState & {
  terminal: number;
  outcome: TerminalOutcome;
} {
  return value.kind === "session" && (value.terminal ?? 0) > 0 &&
    (value.terminalObservedLive === true || value.terminalOrigin === "live") &&
    value.evidence?.work === false && value.outcome !== undefined;
}

/** A successor can already own work when its predecessor's live end arrives. */
export function supersededLiveRunEnded(
  value: EntityState,
): value is EntityState & { terminal: number; outcome: TerminalOutcome } {
  const terminal = value.terminal ?? 0;
  return value.kind === "session" && terminal > 0 &&
    (value.terminalObservedLive === true || value.terminalOrigin === "live") &&
    value.outcome !== undefined && value.evidence?.work === true &&
    value.runStartedAt !== undefined && value.runStartedAt >= terminal;
}

/** Missing facts from an older peer never authorize automation. PTYs and
 * unseen-failed helpers are intentionally not native work or pending input. */
export function hasNoPendingActivity(value: EntityState): boolean {
  const evidence = value.evidence;
  return evidence?.work === false &&
    evidence.nativePendingPermissions === 0 && evidence.questions === 0 &&
    evidence.descendants.activeWork === 0 &&
    evidence.descendants.pendingInputs === 0;
}

export function settledOccurrence(value: EntityState): boolean {
  const evidence = value.evidence;
  return liveRunEnded(value) && value.outcome === "succeeded" &&
    hasNoPendingActivity(value) && evidence?.permissionSlotHeld !== true &&
    evidence?.settlement?.live === true &&
    evidence.settlement.id === value.terminal &&
    evidence.settlement.outcome === "succeeded";
}
