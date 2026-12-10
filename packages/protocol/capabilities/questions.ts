// SPDX-License-Identifier: LGPL-3.0-only
import type { QuestionRequest } from "../content.ts";
import type { OperationContext } from "../requests.ts";
export interface QuestionsCapability {
  pendingReply?: import("../pending-reply.ts").PendingReplyPort;
  listQuestions(
    sessionID: string,
    signal?: AbortSignal,
  ): Promise<QuestionRequest[]>;
  /** Live inventory evidence for the exact question about to be answered. */
  currentQuestion?(requestID: string, signal?: AbortSignal): Promise<boolean>;
  answerQuestion(
    requestID: string,
    answers?: string[][],
    operation?: OperationContext,
  ): Promise<void>;
}
export interface QuestionsCapabilities {
  questions: QuestionsCapability;
}
export const legacyQuestionsCapabilities:
  readonly (keyof QuestionsCapabilities)[] = ["questions"];
