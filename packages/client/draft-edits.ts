// SPDX-License-Identifier: LGPL-3.0-only
import { inlineChip, removeChip, replaceDraftRange } from "./draft-content.ts";
import { type Draft, type DraftChange, emptyDraft } from "./drafts.ts";

export type DraftSelection = { start: number; end: number };
export type DraftEdit =
  | { kind: "replace"; range: DraftSelection; text: string; expected?: Draft }
  | { kind: "remove"; id: string }
  | { kind: "undo" | "redo" };
type Content = Pick<Draft, "input" | "chips">;
type EditPoint = { content: Content; range: DraftSelection };

export const draftCaret = (offset: number): DraftSelection => ({
  start: offset,
  end: offset,
});

function sameContent(left: Content, right: Content): boolean {
  return left.input === right.input &&
    left.chips.length === right.chips.length &&
    left.chips.every((chip, index) => {
      const other = right.chips[index];
      return chip.id === other.id && chip.start === other.start &&
        chip.end === other.end;
    });
}

/** In-memory edit journal; the writer remains the only live draft authority. */
export function createDraftEdits(write: (change: DraftChange) => Draft): {
  record(current: Draft, next: Draft, before: DraftSelection): void;
  settle(update: DraftChange): void;
  apply(edit: DraftEdit, before: DraftSelection): DraftSelection;
} {
  const past: EditPoint[] = [], future: EditPoint[] = [];
  let head: Content | undefined;
  const remember = (draft: Draft, range: DraftSelection): EditPoint => ({
    content: { input: draft.input, chips: draft.chips },
    range,
  });
  const align = (current: Draft) => {
    if (head && !sameContent(head, current)) past.length = future.length = 0;
    head = current;
  };
  const record = (current: Draft, next: Draft, before: DraftSelection) => {
    align(current);
    if (sameContent(current, next)) return;
    past.push(remember(current, before));
    if (past.length > 100) past.shift();
    future.length = 0;
    head = next;
  };
  return {
    record,
    /** Async chip facts also belong to atoms currently held only by undo/redo.
     * Never replay text, removals or coordinates into a historical edit point. */
    settle(update) {
      function reconcile(content: Content): Content {
        const draft = { ...emptyDraft(), ...content };
        const next = typeof update === "function" ? update(draft) : update;
        const live = new Map(next.chips.map((chip) => [chip.id, chip]));
        return {
          ...content,
          chips: content.chips.map((chip) => {
            const latest = live.get(chip.id);
            return latest
              ? {
                ...latest,
                label: chip.label,
                start: chip.start,
                end: chip.end,
              }
              : chip;
          }),
        };
      }
      if (head) head = reconcile(head);
      for (const point of [...past, ...future]) {
        point.content = reconcile(point.content);
      }
    },
    apply(edit: DraftEdit, before: DraftSelection): DraftSelection {
      let after = before;
      write((current) => {
        if (edit.kind === "undo" || edit.kind === "redo") {
          align(current);
          const from = edit.kind === "undo" ? past : future;
          const to = edit.kind === "undo" ? future : past;
          const target = from.pop();
          if (!target) return current;
          to.push(remember(current, before));
          const live = new Map(current.chips.map((chip) => [chip.id, chip]));
          head = {
            ...target.content,
            chips: target.content.chips.map((chip) => {
              const latest = live.get(chip.id);
              return latest && latest.label === chip.label
                ? { ...latest, start: chip.start, end: chip.end }
                : chip;
            }),
          };
          after = target.range;
          return { ...current, ...head };
        }
        if (edit.kind === "remove") {
          const chip = current.chips.find((chip) => chip.id === edit.id);
          if (!chip) return current;
          const next = removeChip(current, edit.id);
          record(current, next, before);
          if (inlineChip(chip)) after = draftCaret(chip.start);
          return next;
        }
        if (
          edit.kind !== "replace" || edit.expected &&
            (edit.expected.mode !== current.mode ||
              !sameContent(current, edit.expected))
        ) return current;
        const { start, end } = edit.range;
        if (start === end && !edit.text) return current;
        const next = replaceDraftRange(current, start, end, edit.text);
        after = draftCaret(next.start + edit.text.length);
        record(current, next.draft, before);
        return next.draft;
      });
      return after;
    },
  };
}
