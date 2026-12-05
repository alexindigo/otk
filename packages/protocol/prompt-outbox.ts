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
/** One Prompt Ledger record as the browser sees it. The state is the fact;
 * the flags are what the ledger would accept now, so the bubble never guesses. */
export interface OutboxItem {
  messageID: string;
  createdAt: number;
  parts: (PromptPart | {
    kind: "file";
    source: "queued-upload";
    name: string;
    mime: string;
  })[];
  intent: "queue" | "steer";
  state: import("./prompt-ledger.ts").LedgerState;
  /** Recall would take this record back now (OTK's copy or native pending). */
  recallable?: true;
  /** Exact native evidence can resolve this unknown delivery. */
  checkable?: true;
  /** Explicit Send again may create a new linked intent (decision 3). */
  resendable?: true;
  /** The branch boundary a consent hold is bound to. */
  consentBoundary?: string;
  /** This intent repeats an unconfirmed one (Send again). */
  linkedTo?: string;
  /** The intent an explicit Send again created from this one. */
  resentAs?: string;
}
export interface OutboxFrame {
  t: "session.outbox";
  sessionID: string | null;
  items: OutboxItem[];
  /** Records that left this frame, with the state they left in. */
  settled?: readonly {
    messageID: string;
    state: import("./prompt-ledger.ts").LedgerState;
  }[];
  /** Live ERR5 notification reference, not a second retained failure. */
  rejection?: { messageID: string; failure: PublicFailure };
}
export interface OutboxWriteReceipt {
  messageID: string;
  state: import("./prompt-ledger.ts").LedgerState;
}
export interface OutboxStatus {
  state: import("./prompt-ledger.ts").LedgerState;
  /** The fingerprint a re-Send of this recalled identity must name. */
  afterRecall?: string;
  /** Same record as the session view while the ledger holds its input. */
  item?: OutboxItem;
}
