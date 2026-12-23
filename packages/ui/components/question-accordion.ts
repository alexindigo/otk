// SPDX-License-Identifier: LGPL-3.0-only
import { answerOf, type QuestionDraft } from "@otk/client";
import { createSignal } from "solid-js";

export function questionAnswerSummary(
  draft: QuestionDraft,
): string | undefined {
  return answerOf(draft).join(", ") || undefined;
}

export function initialOpenQuestions(
  count: number,
  drafts: readonly QuestionDraft[],
): number[] {
  if (!count) return [];
  return [nextUnansweredQuestion(drafts, -1) ?? 0];
}

export function toggleQuestionItem(
  open: readonly number[],
  index: number,
): number[] {
  return open.includes(index)
    ? open.filter((item) => item !== index)
    : [...open, index];
}

export function nextUnansweredQuestion(
  drafts: readonly QuestionDraft[],
  afterIndex: number,
): number | undefined {
  const next = drafts.findIndex((draft, index) =>
    index > afterIndex && !questionAnswerSummary(draft)
  );
  if (next !== -1) return next;
  const wrapped = drafts.findIndex((draft, index) =>
    index <= afterIndex && !questionAnswerSummary(draft)
  );
  return wrapped !== -1 ? wrapped : undefined;
}

/** Local disclosure state for one mounted request, seeded once from its draft. */
export function createQuestionAccordion(count: number, initial: number[]) {
  const [openItems, setOpenItems] = createSignal(initial);
  const [current, select] = createSignal(initial[0] ?? 0);
  const allItems = Array.from({ length: count }, (_, index) => index);
  return {
    openItems,
    current,
    select,
    open(index: number) {
      select(index);
      setOpenItems((open) => open.includes(index) ? open : [...open, index]);
    },
    toggle(index: number) {
      select(index);
      setOpenItems((open) => toggleQuestionItem(open, index));
    },
    toggleAll() {
      setOpenItems(openItems().length === allItems.length ? [] : allItems);
    },
  };
}
