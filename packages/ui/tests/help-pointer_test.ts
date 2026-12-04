// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { retainsHelpPointer } from "../components/surface/help-pointer.ts";

Deno.test("help keeps its own pointer gesture until click", () => {
  for (const type of ["pointerover", "pointerdown"]) {
    assertEquals(retainsHelpPointer(type, true), true);
    assertEquals(retainsHelpPointer(type, false), false);
  }
  assertEquals(retainsHelpPointer("click", true), false);
  assertEquals(retainsHelpPointer("focus", true), false);
});
