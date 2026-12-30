// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  attachChip,
  draftSegments,
  editDraft,
  editorSave,
  insertChip,
  recalledChip,
  reconcileInput,
  removeChip,
  serialize,
} from "../draft-content.ts";
import { emptyDraft } from "../drafts.ts";
import { historyDraft } from "../prompt-history.ts";

Deno.test("Recall uses the original wire mention text and offsets, and leaves unmatched data independent", () => {
  const input = "Review @file.txt";
  const part = {
    kind: "file",
    source: "path",
    path: "file.txt",
    mention: { start: 7, end: 16, text: "@file.txt" },
  } as const;
  const offset = "Earlier\n\n".length;
  const chip = recalledChip(part, input, offset);
  assertEquals([chip.label, chip.start, chip.end], [
    "@file.txt",
    offset + 7,
    offset + 16,
  ]);
  assertEquals(
    serialize({
      ...emptyDraft(),
      input,
      chips: [recalledChip(part, input, 0)],
    }),
    [
      { kind: "text", text: input },
      part,
    ],
  );
  assertEquals(recalledChip(part, "Other", 0).start, undefined);
});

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

Deno.test("inline image mentions rebase past long text pastes and survive Recall and editor relocation", () => {
  const paste = "one\n".repeat(200);
  const pasted = insertChip(emptyDraft(), 0, 0, "Pasted 201 lines", {
    kind: "text",
    text: paste,
  });
  const name = "pasted-image-1.png", label = `@${name}`;
  const part = {
    kind: "file",
    source: "upload",
    name,
    mime: "image/png",
    dataBase64: "eA==",
  } as const;
  const draft = insertChip(
    pasted,
    pasted.input.length,
    pasted.input.length,
    label,
    part,
  );
  const parts = serialize(draft);
  const input = `${paste} ${label} `;
  assertEquals(parts, [
    { kind: "text", text: input },
    {
      ...part,
      mention: {
        start: paste.length + 1,
        end: paste.length + 1 + label.length,
        text: label,
      },
    },
  ]);
  const recalled = historyDraft({ input, parts, mode: "normal", time: 1 });
  assertEquals(recalled.chips[0].label, label);
  assertEquals(serialize(recalled), parts);
  const edited = editorSave({
    ...recalled,
    editor: { text: "Earlier " + input },
  });
  assertEquals(serialize(edited)[1], {
    ...part,
    mention: {
      start: paste.length + 9,
      end: paste.length + 9 + label.length,
      text: label,
    },
  });
});

Deno.test("metadata-only image Recall restores matching mentions and keeps tag-free or stale images in the tray", () => {
  const name = "pasted-image-1.png", tag = `@${name}`;
  const part = {
    kind: "file",
    source: "history",
    name,
    mime: "image/png",
    size: 1,
    messageID: "message",
    partID: "file:0",
  } as const;
  const mention = { start: 7, end: 7 + tag.length, text: tag };
  const input = `Review ${tag}`;
  const recalled = historyDraft({
    input,
    mode: "normal",
    time: 1,
    parts: [{ ...part, mention }],
  });
  assertEquals([
    recalled.chips[0].label,
    recalled.chips[0].start,
    recalled.chips[0].end,
  ], [
    tag,
    mention.start,
    mention.end,
  ]);
  assertEquals(serialize(recalled), [{ kind: "text", text: input }, {
    ...part,
    mention,
  }]);
  for (
    const file of [part, {
      ...part,
      mention: { ...mention, text: "@other.png" },
    }]
  ) {
    const tray = historyDraft({
      input: "Review",
      mode: "normal",
      time: 1,
      parts: [file],
    });
    assertEquals(tray.input, "Review");
    assertEquals(tray.chips[0].label, "Image 1");
    assertEquals(tray.chips[0].start, undefined);
    assertEquals(serialize(tray), [{ kind: "text", text: "Review" }, part]);
  }
});
