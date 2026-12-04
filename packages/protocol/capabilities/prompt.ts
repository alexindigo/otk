// SPDX-License-Identifier: LGPL-3.0-only
import type {
  PromptEvidence,
  PromptInput,
  PromptReceipt,
  WithdrawReceipt,
} from "../rpc.ts";
import type { OperationContext } from "../requests.ts";
export interface PromptCapability {
  prompt(
    input: PromptInput,
    operation?: OperationContext,
  ): Promise<PromptReceipt | void>;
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
