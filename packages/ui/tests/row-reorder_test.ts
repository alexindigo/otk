// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { rowDropElement } from "../components/row-reorder.ts";

Deno.test("drop discovery ignores only the marker, not unrelated overlays", () => {
  const marker = {
    closest: (selector: string) =>
      selector === ".otk-project-drop" ? {} as Element : null,
  };
  const unrelated = { closest: () => null };
  const row = { closest: () => null };
  assertStrictEquals(rowDropElement([marker, row]), row);
  assertStrictEquals(rowDropElement([unrelated, marker, row]), unrelated);
  assertEquals(rowDropElement([marker]), undefined);
});
