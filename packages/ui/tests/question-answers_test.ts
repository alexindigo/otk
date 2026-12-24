// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { Part, QuestionCall } from "@otk/protocol";
import {
  isSettledQuestion,
  questionCallAnswers,
  settledQuestionCalls,
} from "../components/question-answers.ts";

const call: QuestionCall = {
  tool: "question",
  callID: "question",
  status: "completed",
  time: { start: 1, end: 2 },
  questions: [
    {
      text: "Where?",
      options: [],
      answer: ["Local socket"],
    },
    { text: "What?", options: [], answer: ["Changes", "Custom\ntext"] },
    { text: "When?", options: [] },
  ],
};

Deno.test("settled answers keep response time and answer text per item without topics", () => {
  const [transport, events, unanswered] = questionCallAnswers(call);
  assertEquals(transport, {
    question: "Where?",
    answer: "Local socket",
    answered: true,
    at: 2,
  });
  assertEquals(events.topic, undefined);
  assertEquals(events.answer, "Changes\nCustom\ntext");
  assertEquals(unanswered.answer, "(no answer)");
  assertEquals(unanswered.answered, false);
  assertEquals(unanswered.at, undefined);
  assertEquals(
    questionCallAnswers({ ...call, status: "denied" })[2].answer,
    "Dismissed",
  );
});

Deno.test("fallback transcript records include settled questions in source order", () => {
  const statuses = [
    "pending",
    "completed",
    "running",
    "denied",
    "error",
  ] as const;
  const parts = statuses.map((status): Part => ({
    id: status,
    kind: "tool",
    call: { ...call, callID: status, status },
  }));
  assertEquals(
    statuses.filter((status) => isSettledQuestion({ ...call, status })),
    ["completed", "denied", "error"],
  );
  assertEquals(
    settledQuestionCalls([
      { parts: parts.slice(0, 2) },
      { parts: parts.slice(2) },
    ]).map(({ callID }) => callID),
    ["completed", "denied", "error"],
  );
});
