// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { type Draft, emptyDraft, removeChip, serialize } from "@otk/client";
import { upload } from "../components/prompt/attachments.ts";
import { type ComposerBindings, PromptRegistry } from "../registries/prompt.ts";
import { registerAttachmentsPrompt } from "../features/prompt/attachments.tsx";

function composer(input: string, start: number, end: number) {
  let draft = { ...emptyDraft(), input };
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
