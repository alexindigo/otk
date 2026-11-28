// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { insertChip } from "../draft-content.ts";
import { createDraftEdits, draftCaret } from "../draft-edits.ts";
import { createDrafts, emptyDraft } from "../drafts.ts";

Deno.test("draft edit undo restores atom identity and redo preserves current choices", () => {
  const write = createDrafts().writer("edit");
  const original = insertChip({ ...emptyDraft(), input: "A B" }, 2, 2, "@f", {
    kind: "file",
    source: "path",
    path: "f",
  });
  write(original);
  const edits = createDraftEdits(write);
  const chip = original.chips[0];
  assertEquals(
    edits.apply({ kind: "remove", id: chip.id }, draftCaret(4)),
    draftCaret(2),
  );
  assertEquals(write((current) => current).input, "A  B");
  write((current) => ({ ...current, agent: "reviewer" }));
  assertEquals(edits.apply({ kind: "undo" }, draftCaret(2)), draftCaret(4));
  assertEquals(write((current) => current), { ...original, agent: "reviewer" });
  assertEquals(edits.apply({ kind: "redo" }, draftCaret(4)), draftCaret(2));
  assertEquals(write((current) => current).chips, []);
  assertEquals(write((current) => current).agent, "reviewer");
});

Deno.test("an IME commit can't replace a newer draft or rewind a recall", () => {
  const write = createDrafts().writer("edit");
  const original = write({ ...emptyDraft(), input: "A" });
  const edits = createDraftEdits(write);
  edits.apply(
    { kind: "replace", range: draftCaret(1), text: "B" },
    draftCaret(1),
  );
  const recall = write({ ...emptyDraft(), input: "recalled" });
  edits.apply({
    kind: "replace",
    range: draftCaret(1),
    text: "新",
    expected: original,
  }, draftCaret(1));
  edits.apply({ kind: "undo" }, draftCaret(recall.input.length));
  assertEquals(write((current) => current), recall);
});
