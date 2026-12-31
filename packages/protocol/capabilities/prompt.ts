// SPDX-License-Identifier: LGPL-3.0-only
import type {
  PromptBlocked,
  PromptEvidence,
  PromptInput,
  PromptReceipt,
  WithdrawReceipt,
} from "../rpc.ts";
import type { OperationContext } from "../requests.ts";

/** What a native prompt port can honor, declared by the adapter (D119).
 * Each guarantee is separate: a native queue does not reserve the next turn. */
export interface PromptDeliveryCapability {
  /** `native`: native admits Queue input while busy. `after-idle`: OTK holds
   * it until the session is idle. */
  queue: "native" | "after-idle";
  /** Native next-step Steer exists. */
  steer: boolean;
  /** `native-pending`: an exact pending input can be cancelled until it is
   * promoted. `before-handoff`: only OTK's own copy can be recalled. */
  recall: "native-pending" | "before-handoff";
  interruptScope:
    | "session-and-task-jobs"
    | "session-and-attached-work"
    | "session";
  /** A command keeps the message ID OTK gives it, so its ledger record and
   * native's message are one identity. When false, native's message is the
   * command's bubble once it is handed over. */
  commandIdentity: boolean;
  /** Native records a shell command as a user message with OTK's ID. When
   * false, native records it as its own activity record, which is then the
   * shell command's bubble once it is handed over. */
  shellPrompt: boolean;
}

/** A port that declares nothing gets OTK's own queue and no native extras. */
export const localPromptDelivery: PromptDeliveryCapability = {
  queue: "after-idle",
  steer: false,
  recall: "before-handoff",
  interruptScope: "session",
  commandIdentity: true,
  shellPrompt: true,
};

export interface PromptCapability {
  readonly delivery?: PromptDeliveryCapability;
  /** The hosted native-inbox port invokes beforePrompt at every effect fence. */
  readonly fencedPreflight?: true;
  prompt(
    input: PromptInput,
    operation?: OperationContext,
  ): Promise<PromptReceipt | PromptBlocked | void>;
  abort(sessionID: string, operation?: OperationContext): Promise<void>;
  /** Positive evidence from the exact native history or inbox identity. */
  findSubmission?(
    sessionID: string,
    messageID: string,
    signal: AbortSignal,
  ): Promise<PromptReceipt | undefined>;
  /** Only a port with authoritative exact absence may return absent. */
  checkSubmission?(
    sessionID: string,
    messageID: string,
    signal: AbortSignal,
  ): Promise<PromptEvidence>;
  withdraw?(
    sessionID: string,
    messageID: string,
    operation?: OperationContext,
  ): Promise<WithdrawReceipt>;
}
export interface PromptCapabilities {
  prompt: PromptCapability;
  /** The prompt port supports a durable inbox and explicit delivery modes. */
  promptDelivery?: true;
}
export const legacyPromptCapabilities: readonly (keyof PromptCapabilities)[] = [
  "prompt",
];
