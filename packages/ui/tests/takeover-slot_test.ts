// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createTakeoverSlot } from "../components/takeover-slot.ts";

Deno.test("a takeover keeps its measured height through a taller handoff and measures fresh after closing", () => {
  const slot = createTakeoverSlot();
  assertEquals(slot.extent("first"), undefined);
  slot.measured("first", 160.25);
  assertEquals(slot.extent("first"), 160.25);
  slot.measured("first", 200);
  assertEquals(slot.extent("taller"), 160.25);
  slot.measured("taller", 380);
  assertEquals(slot.extent("taller"), 160.25);
  assertEquals(slot.extent(undefined), undefined);
  assertEquals(slot.extent("fresh"), undefined);
  slot.measured("fresh", 380);
  assertEquals(slot.extent("fresh"), 380);
});
