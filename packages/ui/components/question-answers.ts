// SPDX-License-Identifier: LGPL-3.0-only
import type { Part, QuestionCall } from "@otk/protocol";

export interface QuestionAnswer {
  topic?: string;
  question: string;
  answer: string;
  answered?: boolean;
  at?: number;
}

export function isSettledQuestion(call: QuestionCall): boolean {
  return call.status !== "running" && call.status !== "pending";
}

/** Retained question calls can arrive before, or without, their native cut. */
export function settledQuestionCalls(
  segments: readonly { parts: readonly Part[] }[],
): QuestionCall[] {
  return segments.flatMap(({ parts }) =>
    parts.flatMap((part) =>
      part.kind === "tool" && part.call.tool === "question" &&
        isSettledQuestion(part.call)
        ? [part.call]
        : []
    )
  );
}

function questionStatus(call: QuestionCall) {
  switch (call.status) {
    case "denied":
      return "Dismissed";
    case "error":
      return "Question failed";
    case "completed":
      return "(no answer)";
    default:
      return "Awaiting answer";
  }
}

export function questionCallAnswers(call: QuestionCall): QuestionAnswer[] {
  return call.questions.map((question) => {
    const answer = question.answer?.join("\n");
    return {
      question: question.text,
      answer: answer || questionStatus(call),
      answered: !!answer,
      at: answer ? call.time?.end : undefined,
    };
  });
}
