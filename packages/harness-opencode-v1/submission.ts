// SPDX-License-Identifier: LGPL-3.0-only
import type { ModelFact } from "@otk/contract";

export interface NativeSelection {
  agent?: string;
  model?: Required<ModelFact>;
  variant?: string;
  selectionEdits?: readonly ("agent" | "model" | "variant")[];
}

export interface NativePromptReceipt {
  messageID: string;
  state: "accepted" | "queued" | "started";
  delivery?: "queue" | "steer";
  ahead?: readonly ("notification" | "prompt" | "control")[];
}

export type NativeSubmissionReceipt =
  | NativePromptReceipt
  | { state: "unconfirmed"; reason: string };
