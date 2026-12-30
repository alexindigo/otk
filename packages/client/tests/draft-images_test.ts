// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { createDrafts } from "../drafts.ts";
import {
  createDraftImages,
  type DraftImage,
  draftImageSource,
  inlineImageChip,
} from "../draft-images.ts";
import { inlineChip, removeChip, serialize } from "../draft-content.ts";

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
  assertEquals(drafts.current(key).input, "@review.png ");
  assertEquals(drafts.current(key).chips[0].imageSourceKey, source.key);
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
    assertEquals(pending.label, "@review-2.png");
    assertEquals(drafts.current(key).input, "@review-2.png ");
    assertEquals(other.id, "other");
    assertEquals(drafts.current(key).chips.length, 2);
    assertEquals((await action.run()).kind, "refused");
    retry.resolve(part);
    await retry.promise;
    const [settled] = drafts.current(key).chips;
    assertEquals(settled.part, { ...part, name: "review-2.png" });
    assertEquals(settled.validation, undefined);
    assertEquals(settled.pending, false);
    assert(!action.availability().available);
  } finally {
    dispose();
  }
});

Deno.test("inline image icon projection distinguishes pending, recalled, and tray attachments", () => {
  const chip = { id: "image", label: "@review.png", part };
  assertEquals(inlineImageChip(chip), false);
  const inline = { ...chip, start: 0, end: chip.label.length };
  assertEquals(inlineImageChip(inline), true);
  assertEquals(
    inlineImageChip({ ...inline, part: { ...part, dataBase64: "" } }),
    true,
  );
  assertEquals(
    inlineImageChip({
      ...inline,
      part: {
        kind: "file",
        source: "history",
        name: part.name,
        mime: part.mime,
        size: 1,
        messageID: "m",
        partID: "p",
      },
    }),
    true,
  );
  assertEquals(
    inlineImageChip({ ...inline, part: { ...part, mime: "application/pdf" } }),
    false,
  );
  assertEquals(
    inlineImageChip({ ...inline, part: { kind: "text", text: "paste" } }),
    false,
  );
});

Deno.test("task images insert named inline tags and preserve names through byte resolution and retries", async () => {
  const drafts = createDrafts(),
    key = "local/images",
    write = drafts.writer(key);
  const images = createDraftImages(() => key);
  images.mount(key, {
    title: () => key,
    draft: () => drafts.current(key),
    collapsed: () => false,
    suspended: () => false,
    change: write,
    settle: write,
    focus() {},
  });
  write((draft) => ({ ...draft, input: "Review " }));
  const first = Promise.withResolvers<typeof part>();
  const second = Promise.withResolvers<typeof part>();
  const action = (source: string, bytes: Promise<typeof part>) =>
    images.action(() => ({
      key: source,
      name: "image.png",
      mime: "image/png",
      read: () => bytes,
    }));
  await action("first", first.promise).run();
  await action("second", second.promise).run();
  const admitted = drafts.current(key);
  assertEquals(
    admitted.input,
    "Review @pasted-image-1.png @pasted-image-2.png ",
  );
  assert(admitted.chips.every(inlineChip));
  first.resolve(part);
  second.resolve(part);
  await Promise.all([first.promise, second.promise]);
  assertEquals(serialize(drafts.current(key))[2], {
    ...part,
    name: "pasted-image-2.png",
    mention: { start: 27, end: 46, text: "@pasted-image-2.png" },
  });
  const failed = drafts.current(key).chips[0];
  write((draft) => ({
    ...draft,
    chips: draft.chips.map((chip) =>
      chip === failed ? { ...chip, validation: "upload-size" as const } : chip
    ),
  }));
  const retry = Promise.withResolvers<typeof part>();
  await action("first", retry.promise).run();
  assertEquals(drafts.current(key).input, admitted.input);
  assertEquals(drafts.current(key).chips[0].start, failed.start);
  retry.resolve(part);
  await retry.promise;
  assertEquals(drafts.current(key).chips[0].part, {
    ...part,
    name: "pasted-image-1.png",
  });
  write((draft) => removeChip(draft, draft.chips[0].id));
  const third = Promise.withResolvers<typeof part>();
  await action("third", third.promise).run();
  third.resolve(part);
  await third.promise;
  assertEquals(drafts.current(key).chips.at(-1)?.label, "@pasted-image-1.png");
});
