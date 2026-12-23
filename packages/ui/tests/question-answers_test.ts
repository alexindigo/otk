// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { QuestionCall } from "@otk/protocol";
import { questionCallAnswers } from "../components/question-answers.ts";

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
