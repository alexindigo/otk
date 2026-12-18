// SPDX-License-Identifier: LGPL-3.0-only
import {
  type Draft,
  inlineChip,
  insertChip,
  pasteLabel,
  replaceDraftRange,
} from "@otk/client";

export function summarizePaste(text: string, enabled: boolean): boolean {
  return enabled &&
    (text.trim().split("\n").length >= 3 || text.trim().length > 150);
}

/** Apply pasted plain text identically for clipboard paste and terminal Add to prompt. */
export function applyPastedText(
  draft: Draft,
  rawText: string,
  start: number,
  end: number,
  pasteSummary: boolean,
): { draft: Draft; caret: number } {
  const text = rawText.replace(/\r\n?/g, "\n");
  const limit = draft.input.length;
  const from = Math.max(0, Math.min(start, end, limit));
  const to = Math.max(from, Math.min(Math.max(start, end), limit));
  if (summarizePaste(text, pasteSummary)) {
    const next = insertChip(draft, from, to, pasteLabel(text.trim()), {
      kind: "text",
      text: text.trim(),
    });
    const chip = next.chips.find((item) =>
      !draft.chips.some((old) => old.id === item.id)
    );
    return {
      draft: next,
      caret: chip && inlineChip(chip) ? chip.end + 1 : next.input.length,
    };
  }
  const replaced = replaceDraftRange(draft, from, to, text);
  return {
    draft: replaced.draft,
    caret: replaced.start + text.length,
  };
}
