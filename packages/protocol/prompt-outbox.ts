// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptInput, PromptPart } from "./rpc.ts";
import type { ContentSession } from "./content.ts";
import type { PublicFailure } from "./requests.ts";

export type OutboxPrompt = PromptInput & {
  messageID: string;
  mode: "normal";
  branchScope?: { profile: string; boundaryID?: string };
  branchConsent?: string;
  /** A fresh Send may replace only the tombstone that released its draft. */
  afterRecall?: string;
};

/** Bind the choice to the staged tail and distinguish a later restage. */
export function promptBranchBoundary(session: ContentSession): string | null {
  if (!session.revert) return null;
  return JSON.stringify([
    session.revert.boundaryID,
    session.revert.messageIDs,
    session.time.updated,
  ]);
}
export type OutboxID = Pick<OutboxPrompt, "sessionID" | "messageID">;
export type PromptOutboxState =
  | "queued"
  | "forwarding"
  | "forwarded"
  | "uncertain"
  | "rejected"
  | "needs-consent"
  | "recalled";
export interface OutboxItem {
  messageID: string;
  createdAt: number;
  parts: (PromptPart | {
    kind: "file";
    source: "queued-upload";
    name: string;
    mime: string;
  })[];
  state: Exclude<PromptOutboxState, "recalled" | "forwarded">;
  intent: "queue" | "steer";
  reason?: string;
  /** Exact post-handoff absence, not a pre-handoff rejection or a retry. */
  recoverDraft?: true;
  checkable?: true;
  notConfirmed?: true;
  consentBoundary?: string;
}
export interface OutboxFrame {
  t: "session.outbox";
  sessionID: string | null;
  items: OutboxItem[];
  settled?: readonly { messageID: string; state: "forwarded" | "recalled" }[];
  /** Live ERR5 notification reference, not a second retained failure. */
  rejection?: { messageID: string; failure: PublicFailure };
}
export interface OutboxWriteReceipt {
  messageID: string;
  state: PromptOutboxState;
}
export interface OutboxStatus {
  state: PromptOutboxState;
  afterRecall?: string;
  /** Same active row as the session view; terminal records have no payload. */
  item?: OutboxItem;
}
