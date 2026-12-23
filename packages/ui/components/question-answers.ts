// SPDX-License-Identifier: LGPL-3.0-only
import type { QuestionCall } from "@otk/protocol";

export interface QuestionAnswer {
  topic?: string;
  question: string;
  answer: string;
  answered?: boolean;
  at?: number;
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
