// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ModelFact,
  QuestionStepFact,
  ReplyRangeFact,
} from "@otk/contract";
import type { questionTurnBoundaries } from "./question-turns.ts";

/** Inclusive boundary in the native collection's creation order. */
export interface DigestBoundary {
  messageID: string;
  created: number;
}

export interface LatestPrompt {
  id: string;
  agent?: string;
  model?: Required<ModelFact>;
  variant?: string;
}

/** Scalar evidence shared by page reads, speculation and worker coverage. */
export interface TranscriptMetadata {
  prompt?: LatestPrompt;
  boundaries: ReplyRangeFact[];
  questionTurns?: readonly ReturnType<typeof questionTurnBoundaries>[number][];
  questionSteps?: readonly QuestionStepFact[];
  cutoffCreated?: number;
}
