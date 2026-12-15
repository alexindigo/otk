// SPDX-License-Identifier: LGPL-3.0-only
import type { TerminalEvidenceFact } from "@otk/contract";

/** Native acquisition only records these proven terminal outcomes. */
export interface TerminalEvidence {
  terminal?: TerminalEvidenceFact["terminal"];
  runID?: TerminalEvidenceFact["runID"];
  outcome?: "succeeded" | "failed" | "interrupted";
  terminalOrigin?: "live" | "historical";
  terminalObservedLive?: TerminalEvidenceFact["observedLive"];
  legacyAcknowledgement?: TerminalEvidenceFact["acknowledgement"];
  terminalFailure?: TerminalEvidenceFact["failure"];
}

/** Merge terminal facts as a pair. A newer unknown end never inherits old success. */
export function latestTerminal(
  ...values: readonly (TerminalEvidence | undefined)[]
): TerminalEvidence {
  let result: TerminalEvidence = {};
  for (const value of values) {
    if (!value?.terminal || value.terminal < (result.terminal ?? 0)) continue;
    const prior = result;
    const replaces = value.terminal > (result.terminal ?? 0) ||
      !!(value.runID && result.runID && value.runID !== result.runID);
    if (replaces) {
      result = {
        terminal: value.terminal,
        ...(value.runID ? { runID: value.runID } : {}),
        // Explicit absence clears an older outcome in composed activity objects.
        outcome: value.outcome,
        ...(value.terminalOrigin
          ? { terminalOrigin: value.terminalOrigin }
          : {}),
        ...(value.terminalFailure
          ? { terminalFailure: value.terminalFailure }
          : {}),
      };
    } else {
      result = {
        ...result,
        ...(value.runID ? { runID: value.runID } : {}),
        ...(value.outcome ? { outcome: value.outcome } : {}),
        ...(value.terminalOrigin
          ? { terminalOrigin: value.terminalOrigin }
          : {}),
        ...(value.terminalFailure
          ? { terminalFailure: value.terminalFailure }
          : {}),
      };
    }
    const observedLive = value.terminalOrigin === "live" ||
      value.terminalObservedLive === true || !replaces &&
        (prior.terminalOrigin === "live" ||
          prior.terminalObservedLive === true);
    if (observedLive || prior.terminalObservedLive !== undefined) {
      result.terminalObservedLive = observedLive;
    }
    const proof = value.legacyAcknowledgement !== undefined
      ? value.legacyAcknowledgement
      : replaces
      ? undefined
      : prior.legacyAcknowledgement;
    if (proof !== undefined || prior.legacyAcknowledgement !== undefined) {
      // Also overwrite stale proof when composed over other activity fields.
      result.legacyAcknowledgement = proof?.terminal === result.terminal &&
          proof?.runID === result.runID && !observedLive
        ? proof
        : null;
    }
  }
  return result;
}
