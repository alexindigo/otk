// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  closesOnAnchorLeave,
  retainsHelpPointer,
  TRANSIENT_HELP,
} from "../components/surface/help-pointer.ts";

Deno.test("help keeps its own pointer gesture until click", () => {
  for (const type of ["pointerover", "pointerdown"]) {
    assertEquals(retainsHelpPointer(type, true), true);
    assertEquals(retainsHelpPointer(type, false), false);
  }
  assertEquals(retainsHelpPointer("click", true), false);
  assertEquals(retainsHelpPointer("focus", true), false);
});

Deno.test("transient help closes at the anchor boundary, previews do not", () => {
  for (const event of ["pointerleave", "focusout"]) {
    assertEquals(
      closesOnAnchorLeave(TRANSIENT_HELP.closeOn, event, false),
      true,
    );
    assertEquals(
      closesOnAnchorLeave(TRANSIENT_HELP.closeOn, event, true),
      false,
    );
    assertEquals(closesOnAnchorLeave(undefined, event, false), false);
  }
  assertEquals(
    closesOnAnchorLeave(TRANSIENT_HELP.closeOn, "pointerdown", false),
    false,
  );
});
