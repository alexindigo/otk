// SPDX-License-Identifier: LGPL-3.0-only
import type { AppliedSelection } from "../selection-plan.ts";

/** Exact native transcript/tree fingerprint checked across transfer handoff. */
export interface SessionTransferWitness {
  messageCount: number;
  lastMessageID: string | null;
  timeUpdated: number;
  childIDs: readonly string[];
}

/** Native session summary returned when enumerating a live instance. */
export interface NativeSessionSummary {
  id: string;
  parentID?: string;
  directory: string;
  title?: string;
  timeCreated: number;
  timeUpdated: number;
  archived?: boolean;
}

/** Available provider/model entry with its supported effort/variant names. */
export interface AvailableModelEntry {
  provider: string;
  model: string;
  variants: readonly string[];
}

/** Native quiescence, effective selection and witness for one session. */
export interface SessionQuiescenceResult {
  idle: boolean;
  blocked: boolean;
  reason?: string;
  directory: string;
  parentID?: string;
  effectiveSelection: AppliedSelection;
  witness: SessionTransferWitness;
}

/** Exported session payload together with its directory and witness. */
export interface SessionExportResult {
  payload: unknown;
  directory: string;
  witness: SessionTransferWitness;
}

/** Typed classification of one session import attempt on a target instance. */
export type SessionImportOutcome =
  | "imported"
  | "conflict-existing"
  | "conflict-message"
  | "rejected"
  | "unknown";

/** Result of importing one exported session onto a target instance. */
export interface SessionImportResult {
  outcome: SessionImportOutcome;
  reason?: string;
}

/** Adapter-owned session export/import, quiescence and catalog checks. */
export interface SessionTransferCapability {
  listNativeSessions(
    input: Record<string, never>,
    signal?: AbortSignal,
  ): Promise<{ items: readonly NativeSessionSummary[] }>;
  quiescence(
    input: { sessionID: string },
    signal?: AbortSignal,
  ): Promise<SessionQuiescenceResult>;
  availableModels(
    input: { directory: string },
    signal?: AbortSignal,
  ): Promise<{ items: readonly AvailableModelEntry[] }>;
  exportSession(
    input: { sessionID: string },
    signal?: AbortSignal,
  ): Promise<SessionExportResult>;
  importSession(
    input: { sessionID: string; payload: unknown; directory: string },
    signal?: AbortSignal,
  ): Promise<SessionImportResult>;
  exportCredentials?(
    input: Record<string, never>,
    signal?: AbortSignal,
  ): Promise<{ payload?: unknown }>;
  importCredentials?(
    input: { payload: unknown },
    signal?: AbortSignal,
  ): Promise<void>;
  removeUnownedCopy(
    input: { sessionID: string },
    signal?: AbortSignal,
  ): Promise<{ removed: boolean }>;
}

/** Open capability contribution composed into CapabilityContracts. */
export interface SessionTransferCapabilities {
  sessionTransfer: SessionTransferCapability;
}
