// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  attachChip,
  draftSegments,
  editDraft,
  insertChip,
  reconcileInput,
  removeChip,
  serialize,
} from "../draft-content.ts";
import { emptyDraft } from "../drafts.ts";

Deno.test("an edit inside an inline chip removes its entire label and moves later chips", () => {
  const first = insertChip(
    { ...emptyDraft(), input: "before after" },
    7,
    7,
    "Paste label",
    { kind: "text", text: "first" },
  );
  const draft = insertChip(
    first,
    first.input.length,
    first.input.length,
    "second",
    {
      kind: "text",
      text: "second text",
    },
  );
  const next = editDraft(draft, draft.input.replace("Paste", "Pste"));
  assertEquals(next.input, "before  aftersecond ");
  assertEquals(next.chips, [{ ...draft.chips[1], start: 13, end: 19 }]);
  assertEquals(serialize(next), [{
    kind: "text",
    text: "before  aftersecond text ",
  }]);
});

Deno.test("removeChip removes exactly the selected chip when adjacent text repeats its label", () => {
  const spaced = insertChip(
    { ...emptyDraft(), input: "File tail" },
    0,
    0,
    "File",
    {
      kind: "text",
      text: "not the authored word File",
    },
  );
  const draft = { ...spaced, input: "FileFile tail" };
  const next = removeChip(draft, draft.chips[0].id);
  assertEquals(next.input, "File tail");
  assertEquals(next.chips, []);
});

Deno.test("the editable projection keeps empty runs at the edges and between adjacent atoms", () => {
  const both = insertChip(
    insertChip(emptyDraft(), 0, 0, "a", {
      kind: "text",
      text: "first",
    }),
    1,
    2,
    "b",
    { kind: "text", text: "second" },
  );
  const draft = attachChip({ ...both, input: "ab" }, "Image 1", {
    kind: "file",
    source: "history",
    partID: "image-ref",
    messageID: "message",
    name: "image.png",
    mime: "image/png",
    size: 3,
  });
  assertEquals(draftSegments(draft), [
    { kind: "text", text: "" },
    { kind: "chip", chip: both.chips[0] },
    { kind: "text", text: "" },
    { kind: "chip", chip: both.chips[1] },
    { kind: "text", text: "" },
  ]);
  const next = reconcileInput(
    draft,
    "then b",
    new Map([
      [both.chips[1].id, { start: 5, end: 6 }],
    ]),
  );
  assertEquals(next.input, "then b");
  assertEquals(next.chips, [
    { ...both.chips[1], start: 5, end: 6 },
    draft.chips[2],
  ]);
});
