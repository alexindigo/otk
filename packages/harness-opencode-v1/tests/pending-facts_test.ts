// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { belongsToSession } from "../pending-facts.ts";

Deno.test("V1 request ownership follows native parents and stops at a cycle", function testRequestOwnership() {
  const parents = new Map([
    ["child", "parent"],
    ["parent", "child"],
  ]);
  function lookup(id: string) {
    return { parentID: parents.get(id) };
  }
  assertEquals(belongsToSession("child", "child", lookup), true);
  assertEquals(belongsToSession("child", "parent", lookup), true);
  assertEquals(belongsToSession("child", "unrelated", lookup), false);
});
