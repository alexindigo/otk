// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { createDrafts } from "../drafts.ts";
import {
  createDraftImages,
  type DraftImage,
  draftImageSource,
} from "../draft-images.ts";

const part = {
  kind: "file",
  source: "upload",
  name: "review.png",
  mime: "image/png",
  dataBase64: "eA==",
} as const;

Deno.test("draft image source projects only locally available image bytes", () => {
  assertEquals(draftImageSource(part), {
    name: "review.png",
    url: "data:image/png;base64,eA==",
  });
  assertEquals(draftImageSource({ ...part, dataBase64: "" }), undefined);
  assertEquals(
    draftImageSource({ ...part, mime: "application/pdf" }),
    undefined,
  );
  assertEquals(draftImageSource({ kind: "text", text: "image" }), undefined);
  assertEquals(
    draftImageSource({
      kind: "file",
      source: "history",
      name: part.name,
      mime: part.mime,
      size: 1,
      messageID: "message",
      partID: "part",
    }),
    undefined,
  );
});

Deno.test("image admission borrows the selected draft and publishes before reading", async () => {
  const drafts = createDrafts(), key = "local/selected";
  let selected: string | undefined;
  const images = createDraftImages(() => selected);
  let complete!: (value: typeof part) => void;
  const bytes = new Promise<typeof part>((resolve) => complete = resolve);
  let reads = 0;
  const source: DraftImage = {
    key: "source/message/part",
    name: part.name,
    mime: part.mime,
    read: () => {
      assert(drafts.current(key).chips[0]?.pending);
      reads++;
      return bytes;
    },
  };
  const preview = images.action(() => source);
  assert(!preview.availability().available);
  assert(preview.help().includes("No session is selected"));
  selected = key;
  const write = drafts.writer(key);
  let collapsed = true;
  let focused = false;
  const unmount = images.mount(key, {
    title: () => "Selected draft",
    draft: () => drafts.current(key),
    collapsed: () => collapsed,
    suspended: () => false,
    change: write,
    settle: write,
    focus: () => focused = true,
  });
  assert(preview.help().includes("Join the conversation"));
  assertEquals((await preview.run()).kind, "refused");
  assertEquals(reads, 0);
  collapsed = false;
  assert(preview.help().includes("draft in Selected draft"));
  let closed = false;
  const dialog = images.action(() => source, () => {
    closed = true;
  });
  const accepted = dialog.run();
  assert(drafts.current(key).chips[0]?.pending);
  assert(closed);
  assertEquals((await accepted).kind, "shown");
  assert(focused);
  assert(preview.help().includes("already in your draft"));
  assertEquals((await preview.run()).kind, "refused");
  assertEquals(reads, 1);
  unmount();
  selected = "local/other";
  complete(part);
  await bytes;
  assertEquals(drafts.current(key).chips[0].part, part);
  assertEquals(drafts.current("local/other").chips, []);
});

Deno.test("retry replaces only the failed source chip and refuses another attempt while pending", async () => {
  const drafts = createDrafts(), key = "local/selected";
  const images = createDraftImages(() => key), write = drafts.writer(key);
  const dispose = images.mount(key, {
    title: () => "Selected draft",
    draft: () => drafts.current(key),
    collapsed: () => false,
    suspended: () => false,
    change: write,
    settle: write,
    focus: () => {},
  });
  try {
    const retry = Promise.withResolvers<typeof part>();
    const action = images.action(() => ({
      key: "first",
      name: part.name,
      mime: part.mime,
      read: () => retry.promise,
    }));
    write((draft) => ({
      ...draft,
      chips: [
        {
          id: "failed",
          label: "Image 1",
          imageSourceKey: "first",
          part,
          validation: "upload-size",
        },
        { id: "other", label: "Image 2", imageSourceKey: "other", part },
      ],
    }));
    assert(action.availability().available);
    assertEquals((await action.run()).kind, "shown");
    const [pending, other] = drafts.current(key).chips;
    assert(pending.pending);
    assertEquals(pending.label, "Image 1");
    assertEquals(other.id, "other");
    assertEquals(drafts.current(key).chips.length, 2);
    assertEquals((await action.run()).kind, "refused");
    retry.resolve(part);
    await retry.promise;
    const [settled] = drafts.current(key).chips;
    assertEquals(settled.part, part);
    assertEquals(settled.validation, undefined);
    assertEquals(settled.pending, false);
    assert(!action.availability().available);
  } finally {
    dispose();
  }
});
