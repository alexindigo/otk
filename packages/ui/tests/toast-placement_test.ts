// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { mountToastLayer, toastPlacement } from "../shell/toast-placement.ts";
import { newestToastKey } from "../features/notify/stack-layout.ts";
import type { ToastItem } from "../features/notify/toast.ts";

Deno.test("toasts use the interactive transcript, or retain the modal and frame hosts", () => {
  const conversation = { root: "app", transcript: "session", sheet: false };
  assertEquals(toastPlacement(conversation), {
    mount: "session",
    placement: "transcript",
  });
  assertEquals(toastPlacement({ ...conversation, modal: "dialog" }), {
    mount: "dialog",
    placement: "frame",
  });
  assertEquals(toastPlacement({ ...conversation, sheet: true }), {
    mount: "app",
    placement: "frame",
  });
  assertEquals(toastPlacement({ root: "app", sheet: false }), {
    mount: "app",
    placement: "frame",
  });
  assertEquals(toastPlacement({ sheet: false }), {
    mount: undefined,
    placement: "frame",
  });
});

Deno.test("unmounting a transcript releases only that transcript's toast layer", () => {
  let current: string | undefined;
  function set(update: (previous: string | undefined) => string | undefined) {
    current = update(current);
  }
  const releaseFirst = mountToastLayer("first", set);
  assertEquals(current, "first");
  const releaseSecond = mountToastLayer("second", set);
  releaseFirst();
  assertEquals(current, "second");
  releaseSecond();
  assertEquals(current, undefined);
});

Deno.test("toast reveal follows the leading live card identity", () => {
  const old = { note: { id: "old" } } as ToastItem;
  const newest = { note: { id: "new" } } as ToastItem;
  assertEquals(newestToastKey([]), undefined);
  assertEquals(
    newestToastKey([
      { item: old, vacant: true },
      { item: newest, vacant: false },
      { item: old, vacant: false },
    ]),
    "new",
  );
});
