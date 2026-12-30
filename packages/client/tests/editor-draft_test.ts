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
import { type Draft, draftEditorDirty, emptyDraft } from "../drafts.ts";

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
