// SPDX-License-Identifier: LGPL-3.0-only

export type ManagedInitialScanSettlement =
  | { kind: "complete" }
  | { kind: "retry"; delayMs: number }
  | { kind: "drain" }
  | { kind: "idle" };

/** Decide how a managed reader's inventory scan settles when it finishes, fails, or aborts. */
export function decideManagedInitialScanSettlement(input: {
  aborted: boolean;
  lifetimeAborted: boolean;
  readerReady: boolean;
  failed: boolean;
  startup: boolean;
  done: boolean;
  terminalsComplete: boolean;
  retryAttempt: number;
  maxRetries: number;
  retryMs: number;
  wakeAdvanced: boolean;
}): ManagedInitialScanSettlement {
  if (input.aborted) {
    return input.readerReady && !input.lifetimeAborted
      ? { kind: "drain" }
      : { kind: "idle" };
  }
  if (input.failed) {
    if (input.startup) {
      if (
        input.retryAttempt < input.maxRetries && input.readerReady &&
        !input.lifetimeAborted
      ) {
        return { kind: "retry", delayMs: input.retryMs };
      }
      return { kind: "complete" };
    }
    if (input.wakeAdvanced && input.readerReady && !input.lifetimeAborted) {
      return { kind: "drain" };
    }
    return { kind: "idle" };
  }
  if (input.startup) {
    // An initial scan that reaches done: true (for example V2 with no database
    // yet) or reports terminal coverage has completed its initial sweep and
    // must settle reader.initial.complete so bootstrap/historyPending finishes.
    if (input.done || input.terminalsComplete) {
      return { kind: "complete" };
    }
  }
  if (input.wakeAdvanced) return { kind: "drain" };
  return { kind: "idle" };
}
