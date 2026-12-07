// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { linkContext, linkContextAt } from "../features/link-target.ts";

Deno.test("point-based and DOM links use one context and preserve the target URL", () => {
  const url = "https://example.test/auth?next=%2Fsettings&flow=fixture";
  function lookup(x: number, y: number) {
    return x === 10 && y === 5 ? url : undefined;
  }
  const target = { kind: "link", data: { text: url } };
  assertEquals(linkContext(url), target);
  assertEquals(linkContextAt(lookup, { x: 10, y: 5 }), target);
  assertEquals(linkContextAt(lookup, { x: 10, y: 6 }), undefined);
  assertEquals(linkContextAt(lookup), undefined);
});
