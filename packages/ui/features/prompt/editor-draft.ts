// SPDX-License-Identifier: LGPL-3.0-only
import {
  applyEditorDraftChange,
  type Chip,
  createDraftEdits,
  type Draft,
  draftCaret,
  type DraftEdit,
  type DraftSelection,
  editorDraftView,
  editorSave,
} from "@otk/client";
import { createSignal } from "solid-js";
import type { ComposerBindings } from "../../registries/prompt.ts";
import { applyPastedText } from "../../components/prompt/paste.ts";
import { dropAttachmentsInto, openAttachmentChip } from "./attachments.tsx";

/** A nested paste editor must not replace the outer staged prompt editor. */
export async function openEditorAttachmentChip(
  ctx: Pick<ComposerBindings, "commands" | "change" | "focus"> & {
    readonly(): boolean;
  },
  chip: Chip,
  remove: () => void,
  resume?: () => void,
): Promise<void> {
  if (chip.part.kind !== "text") {
    return openAttachmentChip(ctx, chip, remove, resume);
  }
  const original = chip.part.text;
  const [text, setText] = createSignal(original);
  const handle = await ctx.commands.run<{ close(): void }>("dialog.open", {
    id: "editor",
    input: {
      title: "Edit pasted text",
      plain: true,
      ended: resume,
      get value() {
        return text();
      },
      get dirty() {
        return text() !== original;
      },
      get readonly() {
        return ctx.readonly();
      },
      onChange: setText,
      onSave() {
        if (ctx.readonly()) return;
        ctx.change((current) =>
          applyEditorDraftChange(
            current,
            (view) =>
              editorSave({
                ...view,
                editor: { chipID: chip.id, text: text() },
              }),
          )
        );
        handle?.close();
      },
      onCancel() {
        handle?.close();
      },
    },
  });
}

/** A late preview close must never reopen a saved, cancelled or unmounted editor. */
export function createEditorDialogResume(
  current: () => boolean,
  present: () => void,
): () => void {
  return function resumeEditorDialog() {
    if (current()) present();
  };
}

/** Adapt the shared editor operations without exposing staged writes to the composer. */
export function createEditorDraftBindings(
  ctx: Pick<ComposerBindings, "change" | "captureDraftWriter" | "fail">,
  selection: () => DraftSelection,
  select: (range: DraftSelection) => void,
  pasteSummary: () => boolean,
) {
  const edits = createDraftEdits((update) => change(update));
  const change: ComposerBindings["change"] = (update, caret) => {
    const before = selection();
    let at: number | undefined;
    const result = ctx.change((current) =>
      applyEditorDraftChange(current, (view) => {
        const next = typeof update === "function" ? update(view) : update;
        if (caret !== undefined) edits.record(view, next, before);
        at = typeof caret === "function" ? caret(next) : caret;
        return next;
      })
    );
    if (at !== undefined) select(draftCaret(at));
    return editorDraftView(result);
  };
  function edit(intent: DraftEdit, before: DraftSelection) {
    return edits.apply(intent, before);
  }
  function drop(files: File[]) {
    return dropAttachmentsInto({
      change,
      captureDraftWriter() {
        const settle = ctx.captureDraftWriter();
        return (update) => {
          edits.settle(update);
          return settle(update);
        };
      },
      selection,
      fail: ctx.fail,
    }, files);
  }
  function paste(event: ClipboardEvent) {
    event.preventDefault();
    const data = event.clipboardData;
    if (!data) return;
    if (data.files.length) return drop(Array.from(data.files));
    const { start, end } = selection();
    let caret: number | undefined;
    change((view: Draft) => {
      const applied = applyPastedText(
        view,
        data.getData("text/plain"),
        start,
        end,
        pasteSummary(),
      );
      caret = applied.caret;
      return applied.draft;
    }, () => caret);
  }
  return { change, edit, drop, paste };
}
