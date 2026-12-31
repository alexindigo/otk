// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { AdapterFailure } from "../failure.ts";
import { questionAnswers, userQuestions } from "../questions.ts";

const row = (id: string, extra = {}) => ({
  id,
  header: "Pick",
  question: `${id}?`,
  isOther: false,
  isSecret: false,
  options: [{ label: "A", description: "First" }, { label: "B" }],
  ...extra,
});
const ask = (...questions: unknown[]) =>
  userQuestions({ itemId: "q1", questions, isBlocking: false });

Deno.test("questions keep their order and their native IDs", () => {
  const { request, keys } = ask(row("one"), row("two", { isOther: true }));
  assertEquals(keys, ["one", "two"]);
  assertEquals(request.questions, [
    {
      header: "Pick",
      text: "one?",
      options: [{ label: "A", description: "First" }, { label: "B" }],
      multiple: false,
      custom: false,
    },
    {
      header: "Pick",
      text: "two?",
      options: [{ label: "A", description: "First" }, { label: "B" }],
      multiple: false,
      custom: true,
    },
  ]);
  assertEquals(questionAnswers(keys, [["B"], ["mine"]]), {
    answers: { one: { answers: ["B"] }, two: { answers: ["mine"] } },
  });
});

Deno.test("a question without options is answered by typing", () => {
  assertEquals(ask(row("one", { options: null })).request.questions?.[0], {
    header: "Pick",
    text: "one?",
    options: [],
    multiple: false,
    custom: true,
  });
});

Deno.test("a secret question says that OTK keeps the answer", () => {
  const [question] = ask(row("one", { isSecret: true })).request.questions!;
  assertEquals(question.text.includes("OTK shows and keeps"), true);
});

Deno.test("a dismissal has no answers, and a partial answer is refused", () => {
  assertEquals(questionAnswers(["one", "two"]), { answers: {} });
  assertThrows(() => questionAnswers(["one", "two"], [["A"]]), AdapterFailure);
});

Deno.test("ambiguous or missing questions are refused", () => {
  assertThrows(() => ask(row("one"), row("one")));
  assertThrows(() => ask());
});
