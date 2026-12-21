// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DEFAULT_PREFS, isPreference, preferences } from "../mod.ts";
Deno.test("the visual protocol has no browser-local text size preference", () => {
  assertEquals(Object.hasOwn(DEFAULT_PREFS, "textSize"), false);
  assertEquals(
    preferences.settings("appearance").map(({ key }) => key),
    ["reducedColors", "animationsOff"],
  );
  assertEquals(isPreference("textSize", "125"), false);
});
