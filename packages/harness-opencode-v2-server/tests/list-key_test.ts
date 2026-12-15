// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { sessionListKey } from "../session-lists.ts";

Deno.test("native session list continuations distinguish all, roots and a named parent", function testNativeListScope() {
  const base = { directory: "/work" };
  assertEquals(sessionListKey(base), '["/work",["all"],"",20,null]');
  assertEquals(
    sessionListKey({ ...base, parentID: null, query: "next" }),
    '["/work",["roots"],"next",20,null]',
  );
  assertEquals(
    sessionListKey({ ...base, parentID: "parent", before: "cursor", limit: 3 }),
    '["/work",["parent","parent"],"",3,"cursor"]',
  );
});
