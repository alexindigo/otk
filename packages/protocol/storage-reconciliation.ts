// SPDX-License-Identifier: LGPL-3.0-only
import type { OutboxID, OutboxStatus } from "./prompt-outbox.ts";
import type { IntentIdentity, RequestOrigin } from "./requests.ts";

/** Only stable identities go over the wire; drafts and request inputs stay local. */
export type StorageProbe =
  | { kind: "session"; sessionID: string }
  | ({ kind: "prompt" | "outbox" } & OutboxID)
  | {
    kind: "intent";
    method: string;
    intent: Omit<IntentIdentity, "window"> & {
      window?: string;
      origin?: RequestOrigin;
    };
  };

export type StorageReconcileState =
  | { state: "current"; outbox?: OutboxStatus }
  | { state: "settled" }
  | { state: "refused" }
  // For an intent only: no receipt exists and its original request window
  // can still accept input. This does not authorize a new intent or window.
  | { state: "absent"; inputRequired?: true }
  | { state: "unknown" }
  | { state: "unavailable" }
  | { state: "unconfirmed" }
  | { state: "orphan"; tombstone?: true };

/** Bound native reconciliation work; the caller splits larger inventories. */
export const STORAGE_RECONCILIATION_BATCH = 32;

export function storageProbeKey(probe: StorageProbe): string {
  switch (probe.kind) {
    case "session":
      return JSON.stringify([probe.kind, probe.sessionID]);
    case "prompt":
    case "outbox":
      return JSON.stringify([probe.kind, probe.sessionID, probe.messageID]);
    case "intent":
      return JSON.stringify([
        probe.kind,
        probe.method,
        probe.intent.clientID,
        probe.intent.key,
        probe.intent.window,
        probe.intent.origin,
      ]);
  }
}
