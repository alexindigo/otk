// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  attachChip,
  CommandHub,
  createDrafts,
  emptyDraft,
  insertChip,
  removeChip,
} from "@otk/client";
import type { ImageDialogInput } from "../components/parts/FilePart.tsx";
import { forwardPillClick } from "../components/prompt/pill-click.ts";
import { openAttachmentChip } from "../features/prompt/attachments.tsx";

Deno.test("the ready image pill delegates non-button clicks to its open control", () => {
  const outside = { closest: () => null };
  const inside = { closest: () => ({}) as Element };
  const events: unknown[] = [];
  const button = {
    focus: (options?: FocusOptions) => events.push(options),
    click: () => events.push("click"),
  };
  forwardPillClick(outside, button, false);
  forwardPillClick(inside, button, true);
  assertEquals(events, []);
  forwardPillClick(outside, button, true);
  assertEquals(events, [{ preventScroll: true }, "click"]);
});

Deno.test("the draft opens the shared image dialog with a removal bound to its own chip", async () => {
  const drafts = createDrafts(), key = "local/one", change = drafts.writer(key);
  const draft = change(
    attachChip({ ...emptyDraft(), input: "Keep" }, "Image 1", {
      kind: "file",
      source: "upload",
      name: "example.png",
      mime: "image/png",
      dataBase64: "eA==",
    }),
  );
  const [chip] = draft.chips;
  type Dialog = { id: string; input: ImageDialogInput };
  const opened: { dialog?: Dialog } = {};
  const commands = new CommandHub();
  commands.register({
    id: "dialog.open",
    arguments: { type: "object" },
    title: "Open dialog",
    category: "Dialogs",
    run: (_ctx, input: Dialog) => {
      opened.dialog = input;
    },
  });
  const focus: string[] = [];
  const ctx = { commands, change, focus: (event: string) => focus.push(event) };
  await openAttachmentChip(
    ctx,
    { ...chip, part: { kind: "agent", name: "a" } },
    () => {},
  );
  assertEquals(focus, ["draft-edit"]);
  assertEquals(opened.dialog, undefined);
  await openAttachmentChip(
    ctx,
    chip,
    () => change((now) => removeChip(now, chip.id)),
  );
  assertEquals(opened.dialog?.id, "image");
  const input = opened.dialog?.input;
  assert(input?.removeFromPrompt);
  assertEquals({ name: input.name, url: input.url, facts: input.facts }, {
    name: "example.png",
    url: "data:image/png;base64,eA==",
    facts: "In your draft",
  });
  assertEquals(input.addToPrompt, undefined);
  assertEquals(drafts.current(key).chips, [chip]);
  let closed = false;
  input.removeFromPrompt(() => {
    assertEquals(drafts.current(key).chips, []);
    closed = true;
  });
  assert(closed);
  assertEquals(drafts.current(key).input, "Keep");
});

Deno.test("an inline image opens preview and removal preserves surrounding text", async () => {
  let draft = insertChip(
    { ...emptyDraft(), input: "Keep " },
    5,
    5,
    "@photo.png",
    {
      kind: "file",
      source: "upload",
      name: "photo.png",
      mime: "image/png",
      dataBase64: "eA==",
    },
  );
  const chip = draft.chips[0];
  const commands = new CommandHub();
  let preview: ImageDialogInput | undefined;
  commands.register({
    id: "dialog.open",
    arguments: { type: "object" },
    title: "Open dialog",
    category: "Dialogs",
    run: (_ctx, args: { input: ImageDialogInput }) => {
      preview = args.input;
    },
  });
  const change = (update: import("@otk/client").DraftChange) => {
    draft = typeof update === "function" ? update(draft) : update;
    return draft;
  };
  await openAttachmentChip({ commands, change, focus() {} }, chip, () => {
    change((current) => removeChip(current, chip.id));
  });
  assertEquals(preview?.name, "photo.png");
  assert(preview?.removeFromPrompt);
  preview.removeFromPrompt(() => {});
  assertEquals(draft.input, "Keep  ");
  assertEquals(draft.chips, []);
});
