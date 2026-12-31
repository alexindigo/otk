// SPDX-License-Identifier: LGPL-3.0-only
import type { QuestionFact, RequestFact } from "@otk/contract";
import { AdapterFailure } from "./failure.ts";
import { CodexError } from "./rpc.ts";
import { expectObject, expectText, list, object, text } from "./values.ts";

export type Questions = {
  request: Omit<RequestFact, "id" | "kind">;
  /** Native question IDs in the order the questions are shown. */
  keys: string[];
};

const secretNotice =
  "(Codex marked this answer as secret. OTK shows and keeps what you type.)";

function question(value: unknown): QuestionFact {
  const row = expectObject(value);
  const body = expectText(row.question), header = text(row.header);
  const options = list(row.options).flatMap((entry) => {
    const option = object(entry), label = text(option?.label);
    const description = text(option?.description);
    return label ? [{ label, ...(description && { description }) }] : [];
  });
  return {
    ...(header && { header }),
    text: row.isSecret === true ? `${body}\n${secretNotice}` : body,
    options,
    multiple: false,
    // Without options, typing is the only way to answer.
    custom: row.isOther === true || !options.length,
  };
}

export function userQuestions(value: unknown): Questions {
  const params = expectObject(value), rows = list(params.questions);
  const keys = rows.map((row) => expectText(expectObject(row).id));
  if (!keys.length || new Set(keys).size !== keys.length) {
    throw new CodexError(-32602);
  }
  return {
    request: {
      questions: rows.map(question),
      toolCall: expectText(params.itemId),
    },
    keys,
  };
}

/** Answers by position become answers by native ID. None at all: dismissed. */
export function questionAnswers(
  keys: readonly string[],
  answers?: readonly (readonly string[])[],
) {
  if (answers && answers.length !== keys.length) {
    throw new AdapterFailure("params", "Answer every question.");
  }
  return {
    answers: Object.fromEntries(
      keys.flatMap((key, index) =>
        answers ? [[key, { answers: [...answers[index]] }]] : []
      ),
    ),
  };
}
