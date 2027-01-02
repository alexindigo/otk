// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  buttonClass,
  buttonFaceStyle,
} from "../components/button-appearance.ts";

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

Deno.test("button face paint preserves object and serialized native styles", () => {
  const paint = { "--unsettled-from": "red", "--unsettled-to": "green" };
  assertEquals(buttonFaceStyle(undefined), undefined);
  assertEquals(buttonFaceStyle({ color: "blue" }), { color: "blue" });
  assertEquals(buttonFaceStyle("color:blue"), "color:blue");
  assertEquals(buttonFaceStyle(undefined, paint), paint);
  assertEquals(
    buttonFaceStyle({ color: "blue", "--unsettled-from": "old" }, paint),
    {
      color: "blue",
      ...paint,
    },
  );
  assertEquals(
    buttonFaceStyle("color:blue", paint),
    "color:blue;--unsettled-from:red;--unsettled-to:green",
  );
});
