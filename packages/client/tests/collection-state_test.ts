// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { emptyPaneState, olderPageVisible } from "../collection-state.ts";

Deno.test("a failed read is never reported as empty or loading", () => {
  assertEquals(emptyPaneState("empty", true), "failed");
  assertEquals(emptyPaneState("loading", true), "failed");
  assertEquals(emptyPaneState("empty", false), "empty");
  assertEquals(emptyPaneState("loading", false), "loading");
});

Deno.test("the older-page control stays for a retry after a failed page without rows", () => {
  const visible = (
    state: "loading" | "empty" | "items",
    failed: boolean,
    exhausted = false,
  ) => olderPageVisible({ state, failed, exhausted });
  assertEquals(visible("empty", true), true);
  assertEquals(visible("items", true), true);
  assertEquals(visible("empty", true, true), false);
  assertEquals(visible("empty", false), true);
  assertEquals(visible("loading", false), true);
  assertEquals(visible("loading", true), false);
});
