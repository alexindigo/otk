// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { createToggles } from "../components/Toggles.ts";

Deno.test("dialog preference saves preserve their rejection without changing published preferences", async () => {
  const failure = new Error("Save refused");
  const toggles = createToggles(() => Promise.reject(failure));
  const before = toggles.state.prefs.theme;
  assertEquals(
    await assertRejects(() => toggles.save("theme", "linen")),
    failure,
  );
  assertEquals(toggles.state.prefs.theme, before);
  assertEquals(
    await assertRejects(() => toggles.set("theme", "linen")),
    failure,
  );
});
