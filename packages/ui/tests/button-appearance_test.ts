// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { buttonClass } from "../components/button-appearance.ts";

Deno.test("primary button paint composes with existing geometry without changing neutral controls", () => {
  assertEquals(buttonClass(), undefined);
  assertEquals(buttonClass("otk-pill"), "otk-pill");
  assertEquals(buttonClass(undefined, "primary"), "otk-primary otk-cta-label");
  assertEquals(
    buttonClass("otk-send-button", "primary"),
    "otk-send-button otk-primary otk-cta-label",
  );
  assertEquals(
    buttonClass("otk-pill", "danger-primary"),
    "otk-pill otk-confirm-danger",
  );
  assertEquals(
    buttonClass("otk-terminal-run", "cta-label"),
    "otk-terminal-run otk-cta-label",
  );
});
