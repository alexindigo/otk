// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { nativeAhead } from "../submission-facts.ts";

Deno.test("native pending receipt describes promotion order for the exact inbox item", function testNativeAhead() {
  const items = [
    { id: "a", kind: "notification" },
    { id: "b", kind: "prompt", delivery: "queue" },
    { id: "c", kind: "control", delivery: "steer" },
    { id: "d", kind: "prompt", delivery: "queue" },
  ] as const;
  assertEquals(nativeAhead(items, "b"), ["notification", "control"]);
  assertEquals(nativeAhead(items, "c"), ["notification", "prompt"]);
  assertEquals(nativeAhead(items, "missing"), undefined);
});
