// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  createDrafts,
  type Draft,
  emptyDraft,
  insertChip,
  removeChip,
  serialize,
} from "@otk/client";
import { upload } from "../components/prompt/attachments.ts";
import { type ComposerBindings, PromptRegistry } from "../registries/prompt.ts";
import { registerAttachmentsPrompt } from "../features/prompt/attachments.tsx";
import { dropAttachmentsInto } from "../features/prompt/attachments.tsx";

function composer(
  input: string,
  start: number,
  end: number,
  chips: Draft["chips"] = [],
) {
  let draft = { ...emptyDraft(), input, chips };
  let caret: number | undefined;
  const change: ComposerBindings["change"] = (update, position) => {
    draft = typeof update === "function" ? update(draft) : update;
    caret = typeof position === "function" ? position(draft) : position;
    return draft;
  };
  const registry = new PromptRegistry();
  registerAttachmentsPrompt(registry);
  const [feature] = registry.create({
    mount() {},
    props: {
      get value() {
        return draft;
      },
      connected: true,
    },
    change,
    settleDraft: change,
    captureDraftWriter: () => change,
    selection: () => ({ start, end }),
    fail(error: unknown) {
      throw error;
    },
  } as unknown as ComposerBindings);
  return {
    feature,
    draft: (): Draft => draft,
    caret: () => caret,
    remove: (id: string) => change((current) => removeChip(current, id)),
  };
}

Deno.test("upload keeps the assigned inline image name when bytes finish reading", async () => {
  const file = new File(["bytes"], "image.png", { type: "image/png" });
  assertEquals(await upload(file, "pasted-image-1.png"), {
    kind: "file",
    source: "upload",
    name: "pasted-image-1.png",
    mime: "image/png",
    dataBase64: "Ynl0ZXM=",
  });
  assertEquals((await upload(file)).name, "image.png");
});

Deno.test("image drops insert sequential tags after selected text and settle matching names", async () => {
  const f = composer("😀 keep tail", 3, 7);
  const file = new File(["x"], "image.png", { type: "image/png" });
  const work = f.feature.drop!([file, file]);
  const pending = f.draft();
  assertEquals(
    pending.input,
    "😀 keep@pasted-image-1.png @pasted-image-2.png  tail",
  );
  assertEquals(pending.chips.map((chip) => [chip.label, chip.pending]), [
    ["@pasted-image-1.png", true],
    ["@pasted-image-2.png", true],
  ]);
  assertEquals(f.caret(), pending.chips[1].end! + 1);
  await work;
  assertEquals(serialize(f.draft()), [
    { kind: "text", text: pending.input },
    {
      kind: "file",
      source: "upload",
      name: "pasted-image-1.png",
      mime: "image/png",
      dataBase64: "eA==",
      mention: { start: 7, end: 26, text: "@pasted-image-1.png" },
    },
    {
      kind: "file",
      source: "upload",
      name: "pasted-image-2.png",
      mime: "image/png",
      dataBase64: "eA==",
      mention: { start: 27, end: 46, text: "@pasted-image-2.png" },
    },
  ]);
  assert(f.draft().chips.every((chip) => !chip.pending));
});

Deno.test("Attach and drop share filename disambiguation and reuse removed clipboard names", async () => {
  const f = composer("", 0, 0);
  await f.feature.drop!([
    new File(["a"], "photo.png", { type: "image/png" }),
    new File(["b"], "photo.png", { type: "image/png" }),
    new File(["c"], "photo.png", { type: "image/png" }),
  ]);
  assertEquals(f.draft().chips.map((chip) => chip.label), [
    "@photo.png",
    "@photo-2.png",
    "@photo-3.png",
  ]);
  const clipboard = composer("", 0, 0);
  const file = new File(["a"], "image.png", { type: "image/png" });
  await clipboard.feature.drop!([file, file]);
  clipboard.remove(clipboard.draft().chips[0].id);
  await clipboard.feature.drop!([file]);
  assertEquals(clipboard.draft().chips.map((chip) => chip.label), [
    "@pasted-image-1.png",
    "@pasted-image-2.png",
  ]);
});

Deno.test("non-image drops keep their existing selection replacement behavior", async () => {
  const f = composer("keep replace tail", 5, 12);
  await f.feature.drop!([
    new File(["pdf"], "paper.pdf", { type: "application/pdf" }),
  ]);
  assertEquals(f.draft().input, "keep [PDF 1]  tail");
  assertEquals(f.draft().chips[0].part.kind, "file");
});

Deno.test("nameless non-image drops retain the attachment fallback before and after upload", async () => {
  const f = composer("", 0, 0);
  const work = f.feature.drop!([
    new File(["text"], "", { type: "text/plain" }),
  ]);
  assertEquals(f.draft().chips[0].part, {
    kind: "file",
    source: "upload",
    name: "attachment",
    mime: "text/plain",
    dataBase64: "",
  });
  await work;
  assertEquals(f.draft().chips[0].part, {
    kind: "file",
    source: "upload",
    name: "attachment",
    mime: "text/plain",
    dataBase64: "dGV4dA==",
  });
});

Deno.test("an image drop with a stale caret inside an image chip preserves both attachments", async () => {
  const part = {
    kind: "file",
    source: "upload",
    name: "photo.png",
    mime: "image/png",
    dataBase64: "b2xk",
  } as const;
  const initial = insertChip(emptyDraft(), 0, 0, "@photo.png", part);
  const f = composer(initial.input, 3, 3, initial.chips);
  await f.feature.drop!([new File(["new"], "new.png", { type: "image/png" })]);
  assertEquals(f.draft().chips.length, 2);
  assertEquals(f.draft().chips[0], initial.chips[0]);
  assertEquals(serialize(f.draft()), [
    { kind: "text", text: "@photo.png@new.png  " },
    { ...part, mention: { start: 0, end: 10, text: "@photo.png" } },
    {
      kind: "file",
      source: "upload",
      name: "new.png",
      mime: "image/png",
      dataBase64: "bmV3",
      mention: { start: 10, end: 18, text: "@new.png" },
    },
  ]);
});

Deno.test("upload settlement uses the initiating draft even when the live composer changes sessions", async () => {
  const drafts = createDrafts();
  let key = "local/one";
  const change: ComposerBindings["change"] = (update) =>
    drafts.writer(key)(update);
  const ctx = {
    change,
    settleDraft: change,
    captureDraftWriter: () => drafts.writer(key),
    selection: () => ({ start: 0, end: 0 }),
    fail(error: unknown) {
      throw error;
    },
  };
  const work = dropAttachmentsInto(ctx, [
    new File(["first"], "one.png", { type: "image/png" }),
    new File(["second"], "two.png", { type: "image/png" }),
  ]);
  const inserted = drafts.current(key);
  assert(inserted.chips.every((chip) => chip.pending));
  key = "local/two";
  const other = drafts.writer(key)({
    ...emptyDraft(),
    input: "Keep this draft",
  });
  await work;
  assertEquals(drafts.current(key), other);
  const settled = drafts.current("local/one");
  assertEquals(settled.input, inserted.input);
  assertEquals(settled.chips.map((chip) => chip.pending), [false, false]);
  assertEquals(
    settled.chips.map((chip) =>
      chip.part.kind === "file" && chip.part.source === "upload"
        ? chip.part.dataBase64
        : undefined
    ),
    ["Zmlyc3Q=", "c2Vjb25k"],
  );
});
