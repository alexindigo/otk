// SPDX-License-Identifier: LGPL-3.0-only
import { randomID } from "@otk/protocol";
import type { PromptPart } from "@otk/protocol";
import { type Chip, type Draft, replaceDraftContent } from "./drafts.ts";
import { compactCount, countLabel } from "./count.ts";
// The owner applies transforms synchronously to its latest proposed draft and
// returns that draft, even when rendered inputs still show a committed snapshot.
export function inlineChip(
  chip: Chip,
): chip is Chip & { start: number; end: number } {
  return chip.start !== undefined && chip.end !== undefined;
}

/** Insertion intents must not split an existing atom when their caret is stale. */
export function safeChipInsertionOffset(
  chips: readonly Chip[],
  offset: number,
): number {
  for (const chip of chips) {
    if (inlineChip(chip) && chip.start < offset && offset < chip.end) {
      return chip.end;
    }
  }
  return offset;
}

type InlineChip = Chip & { start: number; end: number };
type ChipRange = Pick<InlineChip, "start" | "end">;
type DraftSegment = { kind: "text"; text: string } | {
  kind: "chip";
  chip: InlineChip;
};

const inDraftOrder = (a: Chip, b: Chip) =>
  (a.start ?? Infinity) - (b.start ?? Infinity);

export function draftSegments(draft: Draft): DraftSegment[] {
  const segments: DraftSegment[] = [];
  let cursor = 0;
  for (const chip of draft.chips.filter(inlineChip).sort(inDraftOrder)) {
    segments.push({
      kind: "text",
      text: draft.input.slice(cursor, chip.start),
    });
    segments.push({ kind: "chip", chip });
    cursor = chip.end;
  }
  segments.push({ kind: "text", text: draft.input.slice(cursor) });
  return segments;
}

/** Only the identities still in the editable text keep an inline position. */
export function reconcileInput(
  draft: Draft,
  input: string,
  positions: ReadonlyMap<string, ChipRange>,
): Draft {
  const chips = draft.chips.flatMap((chip) => {
    if (!inlineChip(chip)) return [chip];
    const range = positions.get(chip.id);
    if (!range) return [];
    return chip.start === range.start && chip.end === range.end
      ? [chip]
      : [{ ...chip, ...range }];
  }).sort(inDraftOrder);
  return input === draft.input && chips.length === draft.chips.length &&
      chips.every((chip, index) => chip === draft.chips[index])
    ? draft
    : { ...draft, input, chips };
}

export function attachChip(
  draft: Draft,
  label: string,
  part: PromptPart,
): Draft {
  return {
    ...draft,
    chips: [...draft.chips, { id: randomID(), label, part }],
  };
}

export function imageFileExtension(mime: string, rawName = ""): string {
  const extension = rawName.trim().match(/\.(png|jpe?g|webp|gif|svg|avif)$/i);
  if (extension) return extension[1].toLowerCase();
  switch (mime.toLowerCase()) {
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/svg+xml":
      return "svg";
    case "image/avif":
      return "avif";
    default:
      return "png";
  }
}

export function isGenericClipboardImageName(rawName: string): boolean {
  const name = rawName.trim();
  return !name || /^image(?:\.[a-z0-9]+)?$/i.test(name);
}

export function nextImageAttachmentName(
  chips: readonly Pick<Chip, "label" | "part">[],
  rawName: string,
  mime: string,
): string {
  const used = new Set<string>();
  for (const chip of chips) {
    if (chip.part.kind !== "file") continue;
    if ("name" in chip.part) used.add(chip.part.name.toLowerCase());
    if (chip.label.startsWith("@")) {
      used.add(chip.label.slice(1).toLowerCase());
    }
  }
  const name = rawName.trim().split(/[\\/]/).at(-1) ?? "";
  const extension = imageFileExtension(mime, name);
  if (isGenericClipboardImageName(name)) {
    let number = 1;
    while (used.has(`pasted-image-${number}.${extension}`)) number++;
    return `pasted-image-${number}.${extension}`;
  }
  const match = name.match(/^(.+)(\.[^.]+)$/);
  const stem = match ? match[1] : name;
  const suffix = match ? match[2] : `.${extension}`;
  let candidate = stem + suffix, number = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${stem}-${number++}${suffix}`;
  }
  return candidate;
}

export function removeChip(draft: Draft, id: string): Draft {
  const chip = draft.chips.find((chip) => chip.id === id);
  if (!chip) return draft;
  return inlineChip(chip)
    ? replaceDraftRange(draft, chip.start, chip.end, "").draft
    : { ...draft, chips: draft.chips.filter((chip) => chip.id !== id) };
}
export function hasDraftContent(draft: Draft): boolean {
  return !!draft.input.trim() ||
    (draft.mode === "normal" && draft.chips.length > 0);
}
export function editDraft(draft: Draft, input: string): Draft {
  let start = 0, oldEnd = draft.input.length, end = input.length;
  while (start < oldEnd && start < end && draft.input[start] === input[start]) {
    start++;
  }
  while (
    oldEnd > start && end > start && draft.input[oldEnd - 1] === input[end - 1]
  ) {
    oldEnd--;
    end--;
  }
  return replaceDraftRange(draft, start, oldEnd, input.slice(start, end)).draft;
}

/** An edit can touch any number of atoms, but never leave part of one. */
export function replaceDraftRange(
  draft: Draft,
  start: number,
  end: number,
  text: string,
): { draft: Draft; start: number } {
  for (const chip of draft.chips) {
    if (!inlineChip(chip) || chip.end <= start || chip.start >= end) continue;
    start = Math.min(start, chip.start);
    end = Math.max(end, chip.end);
  }
  const delta = text.length - (end - start);
  return {
    start,
    draft: {
      ...draft,
      input: draft.input.slice(0, start) + text + draft.input.slice(end),
      chips: draft.chips.flatMap((chip) => {
        if (!inlineChip(chip)) return [chip];
        if (chip.end <= start) return [chip];
        if (chip.start >= end) {
          return delta
            ? [{ ...chip, start: chip.start + delta, end: chip.end + delta }]
            : [chip];
        }
        return [];
      }),
    },
  };
}
export function insertChip(
  draft: Draft,
  start: number,
  end: number,
  label: string,
  part: PromptPart,
): Draft {
  const { draft: next, start: acceptedStart } = replaceDraftRange(
    draft,
    start,
    end,
    label + " ",
  );
  return {
    ...next,
    chips: [...next.chips, {
      id: randomID(),
      label,
      part,
      start: acceptedStart,
      end: acceptedStart + label.length,
    }].sort(inDraftOrder),
  };
}
export function serialize(draft: Draft): PromptPart[] {
  let input = draft.input;
  for (const chip of [...draft.chips].reverse()) {
    if (chip.part.kind === "text" && inlineChip(chip)) {
      input = input.slice(0, chip.start) + chip.part.text +
        input.slice(chip.end);
    }
  }
  return [
    { kind: "text", text: input },
    ...draft.chips.filter((chip) => chip.part.kind !== "text").map((chip) => {
      if (!inlineChip(chip)) return chip.part;
      const delta = draft.chips.reduce(
        (sum, prior) =>
          prior.part.kind === "text" && inlineChip(prior) &&
            prior.end <= chip.start
            ? sum + prior.part.text.length - (prior.end - prior.start)
            : sum,
        0,
      );
      const start = chip.start + delta, end = chip.end + delta;
      return {
        ...chip.part,
        mention: { start, end, text: input.slice(start, end) },
      };
    }),
  ];
}

/** Serialized prompts already contain inline mention text. Recover chip ranges
 * from the same string instead of appending a second copy of the label. */
export function recalledChip(
  part: Exclude<PromptPart, { kind: "text" }>,
  input: string,
  offset: number,
): Chip {
  const { mention, ...content } = part;
  const inline = mention && mention.start >= 0 && mention.end > mention.start &&
    mention.end <= input.length &&
    input.slice(mention.start, mention.end) === mention.text;
  return {
    id: randomID(),
    label: inline
      ? mention.text
      : part.kind === "file" && part.source === "path"
      ? part.label ?? part.path
      : part.name,
    part: content,
    ...(inline
      ? { start: offset + mention.start, end: offset + mention.end }
      : {}),
  };
}
/** Opening arbitrary replacement text cannot retain the old inline ranges. */
export function editorOpenDraft(draft: Draft, initialText?: string): Draft {
  return {
    ...draft,
    editor: {
      text: initialText ?? draft.input,
      chips: initialText !== undefined && initialText !== draft.input
        ? draft.chips.filter((chip) => !inlineChip(chip))
        : [...draft.chips],
    },
  };
}

export function editorDraftView(draft: Draft): Draft {
  return {
    ...draft,
    input: draft.editor?.text ?? draft.input,
    chips: draft.editor?.chips ?? draft.chips,
  };
}

export function applyEditorDraftChange(
  draft: Draft,
  update: (view: Draft) => Draft,
): Draft {
  if (!draft.editor || draft.editor.chipID) return draft;
  const next = update(editorDraftView(draft));
  return { ...draft, editor: { text: next.input, chips: next.chips } };
}

/** Uploads keep their identity across Save; removed/cancelled chips stay gone. */
export function patchDraftOrEditorChip(
  draft: Draft,
  id: string,
  value: Partial<Chip>,
): Draft {
  const patch = (chips: Chip[]) =>
    chips.map((chip) => chip.id === id ? { ...chip, ...value } : chip);
  const committed = draft.chips.some((chip) => chip.id === id);
  const staged = draft.editor?.chips?.some((chip) => chip.id === id);
  if (!committed && !staged) return draft;
  return {
    ...draft,
    ...(committed ? { chips: patch(draft.chips) } : {}),
    ...(staged
      ? { editor: { ...draft.editor!, chips: patch(draft.editor!.chips!) } }
      : {}),
  };
}

export function editorSave(draft: Draft): Draft {
  const editor = draft.editor;
  if (!editor) return draft;
  if (editor.chipID) {
    const chip = draft.chips.find((chip) => chip.id === editor.chipID);
    if (!chip || !inlineChip(chip)) {
      throw new Error("Edited paste was removed from the prompt");
    }
    const label = pasteLabel(editor.text),
      next = replaceDraftRange(draft, chip.start, chip.end, label).draft;
    return {
      ...next,
      editor: undefined,
      chips: [...next.chips, {
        ...chip,
        label,
        end: chip.start + label.length,
        part: { kind: "text" as const, text: editor.text },
      }].sort(inDraftOrder),
    };
  }
  if (editor.chips !== undefined) {
    return replaceDraftContent(draft, {
      input: editor.text,
      mode: draft.mode,
      chips: editor.chips,
    });
  }
  let cursor = 0;
  const chips = draft.chips.flatMap((chip) => {
    if (!inlineChip(chip)) return [chip];
    const start = editor.text.indexOf(chip.label, cursor);
    if (start < 0) return [];
    cursor = start + chip.label.length;
    return [{ ...chip, start, end: cursor }];
  });
  return replaceDraftContent(draft, {
    input: editor.text,
    mode: draft.mode,
    chips,
  });
}
export function pasteLabel(text: string): string {
  const lines = text.split("\n").length;
  return lines >= 3
    ? `Pasted ${countLabel(lines, "line")}`
    : `Pasted ${
      countLabel(text.length, "char", "chars", compactCount(text.length))
    }`;
}
