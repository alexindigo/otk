// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createPreferences } from "../mod.ts";

Deno.test("composer Tab defaults to switching agents and accepts only the two Settings choices", () => {
  const registry = createPreferences();
  assertEquals(registry.defaults().composerTab, "switch-agent");
  const row = registry.settings("composer").find(({ label }) =>
    label === "Tab in the text box"
  );
  assertEquals(row?.settings?.control, {
    kind: "select",
    options: [
      { value: "switch-agent", label: "Switch agent" },
      { value: "move-focus", label: "Move focus" },
    ],
  });
  assertEquals(registry.validate("composerTab", "switch-agent"), true);
  assertEquals(registry.validate("composerTab", "move-focus"), true);
  assertEquals(registry.validate("composerTab", "other"), false);
  assertEquals(registry.validate("composerTab", false), false);
});
