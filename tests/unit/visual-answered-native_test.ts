// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertObjectMatch } from "@std/assert";
import { projectQuestionTranscript, projectReplies } from "@otk/client";
import { QuestionTurnWatch } from "@otk/harness";
import type { Message } from "@otk/protocol";
import {
  type AnsweredInput,
  readAnsweredQuestion,
  readV2AnsweredQuestions,
} from "../support/visual-answered-native.ts";

function answeredInput(version: string): AnsweredInput {
  return {
    version,
    directory: "/project",
    model: { provider: "fixture", model: "studio" },
    promptAt: 1_000,
    askAt: 2_000,
    question: {
      id: "test-ask",
      sessionID: "tstv1-child",
      questions: [{
        text: "Which option?",
        options: [{ label: "Both" }],
        multiple: false,
        custom: true,
      }],
    },
    answers: [["Both"]],
  };
}

for (const version of ["1.19.3", "2.2.6"]) {
  Deno.test(`canonical answered question reads native ${version} records`, async function nativeAnsweredQuestion() {
    const page = await readAnsweredQuestion(answeredInput(version));
    assertEquals(page.older, null);
    const question = page.items.flatMap((message) => message.parts).find((
      part,
    ) => part.kind === "tool" && part.call.tool === "question");
    assert(question?.kind === "tool" && question.call.tool === "question");
    assertEquals(question.call.questions[0].answer, ["Both"]);
    assertEquals(question.call.time, {
      start: 3_000,
      end: 11_000,
      waitsForUser: true,
    });
    assertEquals(page.items.at(-1)?.time.created, 11_000);
  });
  Deno.test(`D111 ${version} publishes distinct agent turn clocks`, async function answerTurnClocks() {
    const page = await readAnsweredQuestion(answeredInput(version));
    assertObjectMatch(page, {
      questionTurns: [{
        firstID: "visual-question-reply",
        lastID: "visual-question-reply",
        calls: ["test-ask"],
        timing: { state: "known", start: 2_000, end: 3_000, workingMs: 1_000 },
      }, {
        firstID: "visual-question-resume",
        lastID: "visual-question-resume",
        calls: [],
        timing: {
          state: "known",
          start: 11_000,
          end: 12_000,
          workingMs: 1_000,
        },
      }],
    });
  });
}

Deno.test("D111 V2 parallel question calls close one response in call order", async function parallelQuestions() {
  const input = answeredInput("2.2.6");
  const second = {
    question: {
      ...input.question,
      id: "second-ask",
      questions: [{ ...input.question.questions[0], text: "What next?" }],
    },
    answers: [["Continue"]],
    started: 3_100,
    answered: 7_000, // It settles before the first call in the batch.
  };
  const ask = {
    firstID: "visual-question-reply",
    lastID: "visual-question-reply",
    calls: ["test-ask", "second-ask"],
    timing: { state: "known", start: 2_000, end: 3_000, workingMs: 1_000 },
  };
  assertObjectMatch(await readV2AnsweredQuestions(input, second, false), {
    questionTurns: [ask],
  });
  const page = await readV2AnsweredQuestions(input, second);
  assertObjectMatch(page, {
    questionTurns: [ask, {
      firstID: "visual-question-resume",
      lastID: "visual-question-resume",
      calls: [],
      timing: { state: "known", start: 11_000, end: 12_000, workingMs: 1_000 },
    }],
  });
  const reply = projectReplies(page.items).find(({ message }) =>
    message.role === "assistant"
  );
  assert(reply);
  const turns = projectQuestionTranscript(
    reply,
    page.questionTurns,
    Object.fromEntries(page.items.map((message) => [message.id, message])),
  );
  assertEquals(
    turns.map((turn) => turn.questions.map(({ callID }) => callID)),
    [["test-ask", "second-ask"], []],
  );
  assertEquals(turns.map((turn) => turn.answers.map((answer) => answer.role)), [
    ["user", "user"],
    [],
  ]);
});

Deno.test("a settlement context row preserves question and continuation boundaries in separate reply runs", async function splitQuestionReply() {
  const page = await readV2AnsweredQuestions(answeredInput("2.2.6"));
  const activity: Message = {
    id: "settled-request",
    sessionID: page.items[0].sessionID,
    role: "context",
    time: { created: 10_500 },
    parts: [],
  };
  const messages = [...page.items, activity];
  const byID = Object.fromEntries(
    messages.map((message) => [message.id, message]),
  );
  const replies = projectReplies(messages).filter(({ message }) =>
    message.role === "assistant"
  );
  assertEquals(replies.length, 2);
  assertEquals(
    replies.map((reply) =>
      projectQuestionTranscript(reply, page.questionTurns, byID)
        .map(({ questions }) => questions.map(({ callID }) => callID))
    ),
    [[["test-ask"]], [[]]],
  );
});

Deno.test("question boundary refresh follows the native parent and not the next prompt", function questionWatch() {
  const watch = new QuestionTurnWatch();
  assertEquals(watch.edge("p"), false);
  assertEquals(watch.edge("p", true), true);
  assertEquals(watch.edge("p"), true);
  assertEquals(watch.edge("new-prompt"), false);
  watch.seed("reopened", [{
    turnID: "reopened",
    firstID: "m",
    lastID: "m",
    calls: ["q"],
  }]);
  assertEquals(watch.edge("reopened"), true);
  assertEquals(watch.edge("p"), false);
});

Deno.test("D111 V2 scalar boundary includes the question before the newest body page", async function questionBeforePage() {
  const page = await readV2AnsweredQuestions(
    answeredInput("2.2.6"),
    undefined,
    true,
    11,
  );
  assert(page.older);
  assert(!page.items.some(({ id }) => id === "visual-question-reply"));
  assertObjectMatch(page, {
    questionTurns: [{
      firstID: "visual-question-reply",
      lastID: "visual-question-reply",
      calls: ["test-ask"],
    }, {
      firstID: "visual-question-resume",
      lastID: "visual-question-resume-10",
      calls: [],
      timing: { state: "known", start: 11_000, end: 22_000, workingMs: 11_000 },
    }],
  });
});
