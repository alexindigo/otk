// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  createDrafts,
  draftCaret,
  type DraftSelection,
  editorDraftView,
  editorOpenDraft,
  editorSave,
  emptyDraft,
  insertChip,
  serialize,
} from "@otk/client";
import {
  createEditorDialogResume,
  createEditorDraftBindings,
  openEditorAttachmentChip,
} from "../features/prompt/editor-draft.ts";
import type { ComposerBindings } from "../registries/prompt.ts";
import type { ImageDialogInput } from "../components/parts/FilePart.tsx";

function editor(initial = emptyDraft(), summary = true) {
  let draft = editorOpenDraft(initial);
  let range = draftCaret(initial.input.length);
  const change: ComposerBindings["change"] = (update) => {
    draft = typeof update === "function" ? update(draft) : update;
    return draft;
  };
  const bindings = createEditorDraftBindings(
    {
      change,
      captureDraftWriter: () => change,
      fail(error) {
        throw error;
      },
    },
    () => range,
    (next) => range = next,
    () => summary,
  );
  return {
    bindings,
    change,
    draft: () => draft,
    view: () => editorDraftView(draft),
    range: () => range,
    select: (next: DraftSelection) => range = next,
    save: () => change(editorSave),
    cancel: () => change((current) => ({ ...current, editor: undefined })),
  };
}

function clipboard(files: File[] = [], text = "") {
  let prevented = false;
  return {
    event: {
      preventDefault() {
        prevented = true;
      },
      clipboardData: { files, getData: () => text },
    } as unknown as ClipboardEvent,
    prevented: () => prevented,
  };
}

Deno.test("staged edit bindings use the shared edit journal for atomic deletion, undo and redo", () => {
  const initial = insertChip(emptyDraft(), 0, 0, "@file", {
    kind: "file",
    source: "path",
    path: "file",
  });
  const f = editor(initial);
  const before = draftCaret(initial.input.length);
  const after = f.bindings.edit(
    { kind: "remove", id: initial.chips[0].id },
    before,
  );
  assertEquals(after, draftCaret(0));
  assertEquals(f.view().chips, []);
  assertEquals(f.draft().chips, initial.chips);
  f.bindings.edit({ kind: "undo" }, after);
  assertEquals(f.view().chips, initial.chips);
  f.bindings.edit({ kind: "redo" }, before);
  assertEquals(f.view().chips, []);
  f.bindings.edit(
    { kind: "replace", range: draftCaret(0), text: "changed" },
    after,
  );
  assertEquals(f.view().input, "changed ");
  assertEquals(f.draft().input, initial.input);
});

Deno.test("fullscreen paste uses shared long-paste chips and records undo at the editor caret", async () => {
  const f = editor({ ...emptyDraft(), input: "before after" });
  f.select(draftCaret(7));
  const paste = clipboard([], "one\r\ntwo\r\nthree");
  await f.bindings.paste(paste.event);
  assert(paste.prevented());
  assertEquals(f.view().input, "before Pasted 3 lines after");
  assertEquals(f.view().chips[0].part, {
    kind: "text",
    text: "one\ntwo\nthree",
  });
  assertEquals(f.range(), draftCaret(22));
  assertEquals(f.draft().chips, []);
  f.bindings.edit({ kind: "undo" }, f.range());
  assertEquals(f.view().input, "before after");
  assertEquals(f.view().chips, []);
  const plain = editor(emptyDraft(), false);
  await plain.bindings.paste(clipboard([], "one\ntwo\nthree").event);
  assertEquals(plain.view().chips, []);
  assertEquals(plain.view().input, "one\ntwo\nthree");
});

Deno.test("fullscreen image paste settles staged bytes and Save commits matching inline names", async () => {
  const f = editor({ ...emptyDraft(), input: "keep tail" });
  f.select({ start: 0, end: 4 });
  const paste = clipboard([
    new File(["bytes"], "image.png", { type: "image/png" }),
  ]);
  const work = f.bindings.paste(paste.event);
  assert(paste.prevented());
  assertEquals(f.view().input, "keep@pasted-image-1.png  tail");
  assertEquals(f.view().chips[0].pending, true);
  assertEquals(f.draft().chips, []);
  await work;
  assertEquals(f.view().chips[0].pending, false);
  f.save();
  const part = serialize(f.draft())[1];
  assertEquals(part, {
    kind: "file",
    source: "upload",
    name: "pasted-image-1.png",
    mime: "image/png",
    dataBase64: "Ynl0ZXM=",
    mention: { start: 4, end: 23, text: "@pasted-image-1.png" },
  });
});

Deno.test("fullscreen drops settle upload bytes after Save, not into a newly opened editor's chips", async () => {
  const f = editor();
  const work = f.bindings.drop([
    new File(["late"], "image.png", { type: "image/png" }),
  ]);
  const pending = f.view().chips[0];
  f.save();
  f.change((current) => editorOpenDraft(current, "replacement"));
  await work;
  assertEquals(f.draft().chips[0].id, pending.id);
  assertEquals(f.draft().chips[0].pending, false);
  assertEquals(f.draft().chips[0].part, {
    kind: "file",
    source: "upload",
    name: "pasted-image-1.png",
    mime: "image/png",
    dataBase64: "bGF0ZQ==",
  });
  assertEquals(f.view().chips, []);
});

Deno.test("Cancel and removal during fullscreen uploads never resurrect discarded attachments", async () => {
  for (const cancel of [true, false]) {
    const f = editor();
    const work = f.bindings.drop([
      new File(["late"], "image.png", { type: "image/png" }),
    ]);
    if (cancel) f.cancel();
    else {
      f.bindings.edit({ kind: "remove", id: f.view().chips[0].id }, f.range());
      f.save();
    }
    await work;
    assertEquals(f.draft().chips, []);
    assertEquals(f.draft().editor, undefined);
  }
});

Deno.test("fullscreen undo and redo restore settled uploads removed while pending", async () => {
  for (const undoInsertion of [false, true]) {
    const f = editor();
    const work = f.bindings.drop([
      new File(["late"], "image.png", { type: "image/png" }),
    ]);
    const chip = f.view().chips[0];
    assertEquals(chip.pending, true);
    f.bindings.edit(
      undoInsertion ? { kind: "undo" } : { kind: "remove", id: chip.id },
      f.range(),
    );
    assertEquals(f.view().chips, []);
    await work;
    assertEquals(f.view().chips, [], "Settlement must not resurrect a chip");
    f.bindings.edit(
      { kind: undoInsertion ? "redo" : "undo" },
      f.range(),
    );
    const restored = f.view().chips[0];
    assertEquals(restored.id, chip.id);
    assertEquals(restored.start, chip.start);
    assertEquals(restored.end, chip.end);
    assertEquals(restored.pending, false);
    assertEquals(restored.part, {
      kind: "file",
      source: "upload",
      name: "pasted-image-1.png",
      mime: "image/png",
      dataBase64: "bGF0ZQ==",
    });
    f.save();
    assertEquals(f.draft().chips[0], restored);
  }
});

Deno.test("fullscreen upload settlement stays with its initiating editor or saved draft after navigation", async () => {
  for (const save of [false, true]) {
    const drafts = createDrafts();
    let key = "local/one";
    drafts.writer(key)(editorOpenDraft(emptyDraft()));
    const change: ComposerBindings["change"] = (update) =>
      drafts.writer(key)(update);
    const ctx = {
      change,
      settleDraft: change,
      captureDraftWriter: () => drafts.writer(key),
      fail(error: unknown) {
        throw error;
      },
    };
    const bindings = createEditorDraftBindings(
      ctx,
      () => draftCaret(0),
      () => {},
      () => true,
    );
    const work = bindings.drop([
      new File(["owned"], "image.png", { type: "image/png" }),
    ]);
    const pending = editorDraftView(drafts.current(key)).chips[0];
    if (save) drafts.writer(key)(editorSave);
    key = "local/two";
    const other = drafts.writer(key)(
      editorOpenDraft({ ...emptyDraft(), input: "Other editor" }),
    );
    await work;
    assertEquals(drafts.current(key), other);
    const origin = drafts.current("local/one");
    assertEquals(origin.editor === undefined, save);
    const chip = editorDraftView(origin).chips[0];
    assertEquals(chip.id, pending.id);
    assertEquals(chip.pending, false);
    assertEquals(chip.part, {
      kind: "file",
      source: "upload",
      name: "pasted-image-1.png",
      mime: "image/png",
      dataBase64: "b3duZWQ=",
    });
  }
});

Deno.test("fullscreen non-image drops preserve selection replacement and upload names", async () => {
  const f = editor({ ...emptyDraft(), input: "keep replace tail" });
  f.select({ start: 5, end: 12 });
  await f.bindings.drop([
    new File(["pdf"], "paper.pdf", { type: "application/pdf" }),
  ]);
  assertEquals(f.view().input, "keep [PDF 1]  tail");
  assertEquals(f.view().chips[0].part, {
    kind: "file",
    source: "upload",
    name: "paper.pdf",
    mime: "application/pdf",
    dataBase64: "cGRm",
  });
  assertEquals(f.draft().input, "keep replace tail");
});

Deno.test("staged image preview removes only from the editor, and nested paste editing preserves outer edits", async () => {
  const f = editor(insertChip(emptyDraft(), 0, 0, "Pasted 3 lines", {
    kind: "text",
    text: "one\ntwo\nthree",
  }));
  await f.bindings.drop([new File(["x"], "image.png", { type: "image/png" })]);
  let input: Record<string, unknown> = {};
  let closes = 0;
  const ctx = {
    commands: {
      run(_id: string, args: { input: Record<string, unknown> }) {
        input = args.input;
        return Promise.resolve({
          close() {
            closes++;
          },
        });
      },
    },
    change: f.change,
    readonly: () => false,
    focus() {},
  } as unknown as Parameters<typeof openEditorAttachmentChip>[0];
  const chip = f.view().chips[1];
  await openEditorAttachmentChip(ctx, chip, () => {
    f.bindings.edit({ kind: "remove", id: chip.id }, f.range());
  });
  assertEquals(input.url, "data:image/png;base64,eA==");
  (input.removeFromPrompt as (close: () => void) => void)(() => closes++);
  assertEquals(f.view().chips.length, 1);
  const paste = f.view().chips[0];
  await openEditorAttachmentChip(ctx, paste, () => {});
  assertEquals(input.plain, true);
  (input.onChange as (text: string) => void)("changed paste");
  assertEquals(input.dirty, true);
  (input.onSave as () => void)();
  assertEquals(f.draft().editor?.chipID, undefined);
  assertEquals(f.view().chips[0].part, { kind: "text", text: "changed paste" });
  assertEquals(f.draft().chips[0].part, {
    kind: "text",
    text: "one\ntwo\nthree",
  });
  assertEquals(closes, 2);
});

Deno.test("nested paste Cancel and readonly Save do not modify staged text", async () => {
  const f = editor(
    insertChip(emptyDraft(), 0, 0, "paste", { kind: "text", text: "original" }),
  );
  let input:
    | { onChange(text: string): void; onSave(): void; onCancel(): void }
    | undefined;
  let closes = 0;
  const ctx = {
    commands: {
      run(_id: string, args: { input: typeof input }) {
        input = args.input;
        return Promise.resolve({
          close() {
            closes++;
          },
        });
      },
    },
    change: f.change,
    readonly: () => true,
    focus() {},
  } as unknown as Parameters<typeof openEditorAttachmentChip>[0];
  await openEditorAttachmentChip(ctx, f.view().chips[0], () => {});
  input!.onChange("discarded");
  input!.onSave();
  assertEquals(f.view().chips[0].part, { kind: "text", text: "original" });
  input!.onCancel();
  assertEquals(closes, 1);
});

Deno.test("image dialog ended resumes the exact staged editor; preview removal stays staged and Cancel rolls back", async () => {
  for (const remove of [false, true]) {
    const initial = insertChip(
      { ...emptyDraft(), input: "Original " },
      9,
      9,
      "@photo.png",
      {
        kind: "file",
        source: "upload",
        name: "photo.png",
        mime: "image/png",
        dataBase64: "eA==",
      },
    );
    const f = editor(initial);
    f.bindings.edit(
      { kind: "replace", range: draftCaret(0), text: "Edited " },
      draftCaret(0),
    );
    const staged = f.draft().editor;
    let preview: ImageDialogInput | undefined;
    let shown = "editor";
    let resumes = 0;
    const resume = createEditorDialogResume(
      () => !!f.draft().editor,
      () => {
        shown = "editor";
        resumes++;
      },
    );
    const ctx = {
      commands: {
        run(id: string, args: { id: string; input: ImageDialogInput }) {
          assertEquals(id, "dialog.open");
          shown = args.id;
          preview = args.input;
          return Promise.resolve({ close() {} });
        },
      },
      change: f.change,
      readonly: () => false,
      focus() {},
    } as unknown as Parameters<typeof openEditorAttachmentChip>[0];
    const chip = f.view().chips[0];
    await openEditorAttachmentChip(ctx, chip, () => {
      f.bindings.edit({ kind: "remove", id: chip.id }, f.range());
    }, resume);
    assertEquals(shown, "image");
    assertEquals(f.draft().editor, staged);
    assertEquals(resumes, 0);
    const close = () => preview!.ended?.();
    if (remove) preview!.removeFromPrompt!(close);
    else close();
    assertEquals(shown, "editor");
    assertEquals(resumes, 1);
    assertEquals(
      f.view().input,
      remove ? "Edited Original  " : "Edited " + initial.input,
    );
    assertEquals(f.view().chips.length, remove ? 0 : 1);
    assertEquals(f.draft().chips, initial.chips);
    f.cancel();
    assertEquals(f.draft().input, initial.input);
    assertEquals(f.draft().chips, initial.chips);
    close();
    assertEquals(
      resumes,
      1,
      "A late preview close must not revive Cancelled edits",
    );
  }
});

Deno.test("nested paste dialog ended resumes its outer staged editor after Save or Cancel", async () => {
  for (const save of [false, true]) {
    const initial = insertChip(emptyDraft(), 0, 0, "paste", {
      kind: "text",
      text: "original",
    });
    const f = editor(initial);
    let resumes = 0;
    const resume = createEditorDialogResume(
      () => !!f.draft().editor,
      () => resumes++,
    );
    let input: {
      onChange(text: string): void;
      onSave(): void;
      onCancel(): void;
      ended?(): void;
    } | undefined;
    const close = () => input!.ended?.();
    const ctx = {
      commands: {
        run(_id: string, args: { input: typeof input }) {
          input = args.input;
          return Promise.resolve({ close });
        },
      },
      change: f.change,
      readonly: () => false,
      focus() {},
    } as unknown as Parameters<typeof openEditorAttachmentChip>[0];
    await openEditorAttachmentChip(ctx, f.view().chips[0], () => {}, resume);
    input!.onChange("changed");
    if (save) input!.onSave();
    else input!.onCancel();
    assertEquals(resumes, 1);
    assertEquals(f.view().chips[0].part, {
      kind: "text",
      text: save ? "changed" : "original",
    });
    assertEquals(f.draft().chips, initial.chips);
  }
});

Deno.test("preview resume guard ignores a retired editor owner", () => {
  let shown = 0;
  createEditorDialogResume(() => false, () => shown++)();
  assertEquals(shown, 0);
});

Deno.test("fullscreen Editor reuses PromptText, PromptPill and the shared image icon; paste editing stays plain", async () => {
  const editor = await Deno.readTextFile(
    new URL("../components/prompt/Editor.tsx", import.meta.url),
  );
  const pill = await Deno.readTextFile(
    new URL("../components/prompt/PromptPill.tsx", import.meta.url),
  );
  assertStringIncludes(editor, "when={!props.plain && props.prompt}");
  assertStringIncludes(editor, "<PromptText");
  assertStringIncludes(editor, "<PromptPill");
  assertStringIncludes(editor, "<Chips");
  assertStringIncludes(editor, "autofocus");
  assertStringIncludes(editor, 'layout="fill"');
  assertStringIncludes(editor, 'as="textarea"');
  assertStringIncludes(pill, "<ImagesIcon />");
  for (
    const path of [
      "../features/prompt/editor.tsx",
      "../components/parts/FilePart.tsx",
    ]
  ) {
    const source = await Deno.readTextFile(new URL(path, import.meta.url));
    assertStringIncludes(source, "ended: (input) => input.ended?.()");
  }
});

Deno.test("shared placeholder overlaps content in a grid without leaving dialog flow", async () => {
  const css = await Deno.readTextFile(
    new URL("../components/EditorPlaceholder.css", import.meta.url),
  );
  const source = await Deno.readTextFile(
    new URL("../components/EditorPlaceholder.tsx", import.meta.url),
  );
  assertStringIncludes(source, 'class="otk-editor-placeholder-content"');
  assertStringIncludes(css, "grid-area: 1 / 1");
  assertStringIncludes(css, "contain: size");
  assertEquals(css.includes("position: absolute"), false);
});
