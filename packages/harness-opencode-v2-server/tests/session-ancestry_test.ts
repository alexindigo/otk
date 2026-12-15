// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { belongsToSession, sessionAncestors } from "../session-ancestry.ts";

Deno.test("native session ancestry stops on a repeated parent or a missing edge", function testNativeAncestry() {
  const lookup = (id: string) =>
    new Map([
      ["child", { parentID: "parent" }],
      ["parent", { parentID: "child" }],
    ]).get(id);
  assertEquals(sessionAncestors("child", lookup), ["parent"]);
  assertEquals(sessionAncestors("missing", lookup), []);
  assertEquals(belongsToSession("child", "parent", lookup), true);
  assertEquals(belongsToSession("child", "child", lookup), true);
  assertEquals(belongsToSession("child", "missing", lookup), false);
});
