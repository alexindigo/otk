// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { dialogDismissal, draftEditorDirty, permitDiscard } from "@otk/client";
import { dialogAction } from "../components/surface/dialog-action.ts";
import { createBackdropGesture } from "../components/surface/backdrop-gesture.ts";

Deno.test("only a complete primary gesture on the backdrop can request dismissal", () => {
  const gesture = createBackdropGesture(), invocation = {};
  gesture.press(1, invocation, false);
  gesture.release(1, true);
  assertEquals(gesture.click(true), undefined);
  gesture.press(1, invocation, true);
  gesture.release(1, false);
  assertEquals(gesture.click(true), undefined);
  gesture.press(1, invocation, true);
  gesture.release(2, true);
  assertEquals(gesture.click(true), undefined);
  gesture.press(1, invocation, true);
  gesture.release(1, true);
  assertEquals(gesture.click(false), undefined);
  assertEquals(gesture.click(true), undefined);
  gesture.press(1, invocation, true);
  gesture.release(1, true);
  gesture.cancel();
  assertEquals(gesture.click(true), undefined);
  gesture.press(1, invocation, true);
  gesture.release(1, true);
  assertEquals(gesture.click(true) === invocation, true);
  assertEquals(gesture.click(true), undefined);
});

Deno.test("confirmation actions publish their local result immediately", async () => {
  let shown = false;
  const result = dialogAction(() => shown = true).run();
  assertEquals(shown, true);
  assertEquals(await result, { kind: "shown" });
});

Deno.test("dialog dismissal never discards implicitly or interrupts pending removal", () => {
  assertEquals(dialogDismissal({ dirty: false, pending: false }), "dismiss");
  assertEquals(dialogDismissal({ dirty: true, pending: false }), "review");
  assertEquals(dialogDismissal({ dirty: false, pending: true }), "block");
  assertEquals(dialogDismissal({ dirty: true, pending: true }), "block");
});

Deno.test("an explicit consent presenter can keep or discard dirty input", () => {
  let prompted = false;
  assertEquals(permitDiscard(false, () => prompted = true), true);
  assertEquals(prompted, false);
  assertEquals(permitDiscard(true, () => false), false);
  assertEquals(permitDiscard(true, () => true), true);
});

Deno.test("the prompt editor compares the current buffer to its owned draft or paste", () => {
  const draft = {
    input: "visible prompt",
    chips: [{
      id: "paste",
      label: "Pasted text",
      part: { kind: "text" as const, text: "pasted source" },
    }],
  };
  assertEquals(draftEditorDirty(draft), false);
  assertEquals(
    draftEditorDirty({ ...draft, editor: { text: draft.input } }),
    false,
  );
  assertEquals(
    draftEditorDirty({ ...draft, editor: { text: "different" } }),
    true,
  );
  assertEquals(
    draftEditorDirty({
      ...draft,
      editor: { chipID: "paste", text: "pasted source" },
    }),
    false,
  );
  assertEquals(
    draftEditorDirty({
      ...draft,
      editor: { chipID: "paste", text: "different" },
    }),
    true,
  );
});
