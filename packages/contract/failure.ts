// SPDX-License-Identifier: LGPL-3.0-only
import type { FailureCode, FailureOutcome } from "./values.ts";

/** Draft 9 A9: safe public failure data; the private cause does not cross.
 * @implementedBy adapter
 */
export interface ContractFailure {
  outcome: FailureOutcome;
  code: FailureCode;
  text: string;
  /** Correlates this refusal with a retained diagnostic, when there is one. */
  diagnosticID?: string;
  retry?: boolean;
  /** A rejected `session` failure may carry `sessionAbsent: true` only when
   * the native producer proved the exact session does not exist. */
  facts?: Readonly<Record<string, unknown>>;
}

/** Safe producer-selected terminal failure evidence, not a thrown exception.
 * @implementedBy adapter
 */
export interface PublicFailureFact {
  code: string;
  retry: "same-intent" | "new-intent" | "none";
  field?: string;
  diagnosticID: string;
  diagnosticSource?: "server";
  facts?: {
    helperStart?: {
      model: { provider: string; model: string };
      agent?: string;
      modelLabel?: string;
    };
    runVerdict?: true;
    action?: string;
    actionLabel?: string;
    target?: {
      sidecarId?: string;
      sessionID?: string;
      directory?: string;
      label?: string;
    };
    reason?: string;
    status?: number;
    recovery?: string;
    details?: string;
    outcome?: "unknown" | "unavailable" | "rejected";
    origin?: "composer" | "palette" | "api" | "session";
    record?: { messageID: string; label?: string };
    revision?: string;
    acknowledged?: true;
  };
}

/** Safe session error observations and their producer-owned revision.
 * @implementedBy adapter
 */
export interface SessionFailureFact {
  revision: number;
  currentRequestID?: string;
  observations: {
    failure?: PublicFailureFact;
    id: string;
    source: "http" | "event";
    message: string;
    kind?: string;
    ref?: string;
    status?: number;
    requestID?: string;
    operation?: "shell" | "command" | "compact";
    eventID?: string;
    cleared?: boolean;
  }[];
}
