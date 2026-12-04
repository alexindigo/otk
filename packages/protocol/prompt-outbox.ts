// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptInput, PromptPart } from "./rpc.ts";

export type OutboxPrompt = PromptInput & {
  messageID: string;
  mode: "normal";
};
export type OutboxID = Pick<OutboxPrompt, "sessionID" | "messageID">;
export type PromptOutboxState =
  | "queued"
  | "forwarding"
  | "forwarded"
  | "uncertain"
  | "rejected"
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
  notConfirmed?: true;
}
export interface OutboxFrame {
  t: "session.outbox";
  sessionID: string | null;
  items: OutboxItem[];
  settled?: readonly { messageID: string; state: "forwarded" | "recalled" }[];
}
export interface OutboxWriteReceipt {
  messageID: string;
  state: PromptOutboxState;
}
