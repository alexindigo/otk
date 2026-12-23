// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { QuestionDraft } from "@otk/client";
import {
  createQuestionAccordion,
  initialOpenQuestions,
  nextUnansweredQuestion,
  questionAnswerSummary,
  toggleQuestionItem,
} from "../components/question-accordion.ts";

const empty: QuestionDraft = { picked: [], own: "", ownChosen: false };
const picked: QuestionDraft = { ...empty, picked: ["Local socket"] };

Deno.test("question accordion starts at the first unanswered item", () => {
  assertEquals(initialOpenQuestions(3, [picked, empty, empty]), [1]);
  assertEquals(initialOpenQuestions(2, [picked, picked]), [0]);
  assertEquals(initialOpenQuestions(1, [empty]), [0]);
  assertEquals(initialOpenQuestions(0, []), []);
});

Deno.test("question items open independently", () => {
  const initial = [1];
  const two = toggleQuestionItem(initial, 0);
  assertEquals(initial, [1]);
  assertEquals(two, [1, 0]);
  assertEquals(toggleQuestionItem(two, 1), [0]);
  assertEquals(toggleQuestionItem([0], 0), []);
});

Deno.test("accordion selection, independent disclosure and bulk actions share one state", () => {
  const accordion = createQuestionAccordion(3, [1]);
  assertEquals(accordion.current(), 1);
  accordion.open(2);
  assertEquals(accordion.openItems(), [1, 2]);
  accordion.toggle(1);
  assertEquals(accordion.openItems(), [2]);
  assertEquals(accordion.current(), 1);
  accordion.toggleAll();
  assertEquals(accordion.openItems(), [0, 1, 2]);
  accordion.toggleAll();
  assertEquals(accordion.openItems(), []);
});

Deno.test("next unanswered wraps and can return to the sole unanswered item", () => {
  const drafts = [empty, picked, empty];
  assertEquals(nextUnansweredQuestion(drafts, 0), 2);
  assertEquals(nextUnansweredQuestion(drafts, 2), 0);
  assertEquals(nextUnansweredQuestion([empty], 0), 0);
  assertEquals(nextUnansweredQuestion([picked], 0), undefined);
});

Deno.test("preview uses selected presets and chosen custom text only", () => {
  assertEquals(
    questionAnswerSummary({ ...empty, own: "Saved draft" }),
    undefined,
  );
  assertEquals(
    questionAnswerSummary({ ...empty, own: "  ", ownChosen: true }),
    undefined,
  );
  assertEquals(
    questionAnswerSummary({
      ...picked,
      own: "  custom\ntext ",
      ownChosen: true,
    }),
    "Local socket, custom\ntext",
  );
});
