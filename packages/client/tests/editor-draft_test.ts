// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import {
  applyEditorDraftChange,
  attachChip,
  editorDraftView,
  editorOpenDraft,
  editorSave,
  insertChip,
  patchDraftOrEditorChip,
  removeChip,
  serialize,
} from "../draft-content.ts";
import {
  createDrafts,
  type Draft,
  draftEditorDirty,
  emptyDraft,
} from "../drafts.ts";
import { appendPrompt } from "../prompt-record.ts";

function image(draft = emptyDraft(), name = "photo.png"): Draft {
  return insertChip(draft, 0, 0, `@${name}`, {
    kind: "file",
    source: "upload",
    name,
    mime: "image/png",
    dataBase64: "",
  });
}

Deno.test("editorOpenDraft stages existing chips and filters stale ranges only for replacement text", () => {
  const draft = attachChip(image(), "helper", {
    kind: "agent",
    name: "helper",
  });
  const opened = editorOpenDraft(draft);
  assertEquals(opened.editor, { text: draft.input, chips: draft.chips });
  assert(opened.editor!.chips !== draft.chips);
  assertEquals(editorOpenDraft(draft, draft.input), opened);
  assertEquals(editorOpenDraft(draft, "replacement").editor, {
    text: "replacement",
    chips: [draft.chips[1]],
  });
});

Deno.test("editorDraftView handles staged, legacy and absent editors without losing choices", () => {
  const draft = { ...image(), agent: "helper", mode: "shell" as const };
  assertEquals(editorDraftView(draft), draft);
  assertEquals(
    editorDraftView({ ...draft, editor: { text: "legacy" } }).chips,
    draft.chips,
  );
  const opened = editorOpenDraft(draft);
  const changed = applyEditorDraftChange(
    opened,
    (view) => image(view, "new.png"),
  );
  const view = editorDraftView(changed);
  assertEquals(view.input, changed.editor!.text);
  assertEquals(view.chips.length, 2);
  assertEquals(view.agent, "helper");
  assertEquals(view.mode, "shell");
  assertEquals(changed.input, draft.input);
  assertEquals(changed.chips, draft.chips);
});

Deno.test("applyEditorDraftChange ignores closed and pasted-text editors", () => {
  const draft = image();
  const update = () => {
    throw new Error("Must not edit this draft");
  };
  assertStrictEquals(applyEditorDraftChange(draft, update), draft);
  const pasted = { ...draft, editor: { chipID: "paste", text: "raw text" } };
  assertStrictEquals(applyEditorDraftChange(pasted, update), pasted);
});

Deno.test("editorSave atomically preserves reordered and newly inserted image identities and ranges", () => {
  const original = image(image(), "second.png");
  const reordered = { ...original, chips: [...original.chips].reverse() };
  const staged = applyEditorDraftChange(
    editorOpenDraft(reordered),
    (view) => image(view, "new.png"),
  );
  const saved = editorSave(staged);
  assertEquals(saved.input, staged.editor!.text);
  assertEquals(saved.chips, staged.editor!.chips);
  assertEquals(saved.chips.length, 3);
  assertEquals(saved.editor, undefined);
  assertEquals(serialize(saved).length, 4);
});

Deno.test("draftEditorDirty includes chip additions, removals, positions and metadata", () => {
  const draft = image();
  const opened = editorOpenDraft(draft);
  assertEquals(draftEditorDirty(opened), false);
  assertEquals(
    draftEditorDirty({ ...opened, editor: { ...opened.editor!, chips: [] } }),
    true,
  );
  assertEquals(
    draftEditorDirty({
      ...opened,
      editor: {
        text: draft.input,
        chips: [...draft.chips, { ...draft.chips[0], id: "new" }],
      },
    }),
    true,
  );
  assertEquals(
    draftEditorDirty({
      ...opened,
      editor: { text: draft.input, chips: [{ ...draft.chips[0], start: 1 }] },
    }),
    true,
  );
  assertEquals(
    draftEditorDirty({
      ...opened,
      editor: {
        text: draft.input,
        chips: [{ ...draft.chips[0], pending: true }],
      },
    }),
    true,
  );
  assertEquals(
    draftEditorDirty({ ...draft, editor: { text: draft.input } }),
    false,
  );
  assertEquals(
    draftEditorDirty({ ...draft, editor: { text: "changed" } }),
    true,
  );
});

Deno.test("patchDraftOrEditorChip settles both staged and committed copies, including Save before upload", () => {
  const draft = image();
  const id = draft.chips[0].id;
  const part = { ...draft.chips[0].part, dataBase64: "eA==" };
  const opened = editorOpenDraft(draft);
  const settled = patchDraftOrEditorChip(opened, id, { part, pending: false });
  assertEquals(settled.chips[0].part, part);
  assertEquals(settled.editor!.chips![0].part, part);
  assertEquals(draftEditorDirty(settled), false);
  const added = applyEditorDraftChange(
    editorOpenDraft(emptyDraft()),
    () => draft,
  );
  assertEquals(patchDraftOrEditorChip(added, id, { part }).chips, []);
  const saved = patchDraftOrEditorChip(editorSave(added), id, { part });
  assertEquals(saved.chips[0].part, part);
  assertEquals(saved.editor, undefined);
  const cancelled = { ...added, editor: undefined };
  assertStrictEquals(
    patchDraftOrEditorChip(cancelled, id, { part }),
    cancelled,
  );
  const removed = applyEditorDraftChange(added, (view) => removeChip(view, id));
  assertStrictEquals(patchDraftOrEditorChip(removed, id, { part }), removed);
});

Deno.test("Cancel discards staged image additions and removals without changing the composer", () => {
  const draft = image();
  const changed = applyEditorDraftChange(
    editorOpenDraft(draft),
    (view) => image(removeChip(view, draft.chips[0].id), "new.png"),
  );
  assertEquals({ ...changed, editor: undefined }, {
    ...draft,
    editor: undefined,
  });
});

Deno.test("appendPrompt relocates incoming chips against each buffer and preserves staged chips", () => {
  const original = image();
  const staged = applyEditorDraftChange(
    editorOpenDraft(original),
    () =>
      image({ ...emptyDraft(), input: "longer staged text " }, "staged.png"),
  );
  const incoming = image();
  const merged = appendPrompt(staged, incoming);
  assertEquals(merged.chips.length, 2);
  assertEquals(merged.editor!.chips!.length, 2);
  assertEquals(merged.editor!.chips![0], staged.editor!.chips![0]);
  for (const view of [merged, editorDraftView(merged)]) {
    const chip = view.chips[1];
    assertEquals(view.input.slice(chip.start, chip.end), chip.label);
    assertEquals(new Set(view.chips.map(({ id }) => id)).size, 2);
  }
  assertEquals(editorSave(merged).chips, merged.editor!.chips);
});

Deno.test("appendText preserves staged editor chips and a pasted-text editor stays unchanged", () => {
  const drafts = createDrafts();
  const staged = applyEditorDraftChange(editorOpenDraft(emptyDraft()), image);
  drafts.writer("editor")(staged);
  drafts.appendText("editor", ["incoming", "more"]);
  const appended = drafts.current("editor");
  assertEquals(appended.editor, {
    ...staged.editor,
    text: staged.editor!.text + "\n\nincoming\n\nmore",
  });
  const pasted = { ...image(), editor: { chipID: "paste", text: "raw" } };
  drafts.writer("paste")(pasted);
  drafts.appendText("paste", ["incoming"]);
  assertEquals(drafts.current("paste").editor, pasted.editor);
});

Deno.test("legacy recall prepends chips to both buffers without losing staged ranges", async () => {
  const drafts = createDrafts();
  const staged = applyEditorDraftChange(
    editorOpenDraft(image()),
    () => image({ ...emptyDraft(), input: "staged tail " }, "staged.png"),
  );
  drafts.writer("editor")(staged);
  const recalled = image(emptyDraft(), "recalled.png");
  await drafts.recall(
    "editor",
    [{
      sessionID: "session",
      messageID: "message",
      mode: "normal",
      parts: serialize(recalled),
    }],
    new Set(),
    () => Promise.resolve(),
    () => Promise.resolve(true),
  );
  const merged = drafts.current("editor");
  assertEquals(merged.editor!.chips!.length, 2);
  assertEquals(merged.editor!.chips![1].id, staged.editor!.chips![0].id);
  for (const view of [merged, editorDraftView(merged)]) {
    for (const chip of view.chips) {
      assertEquals(view.input.slice(chip.start, chip.end), chip.label);
    }
  }
});
