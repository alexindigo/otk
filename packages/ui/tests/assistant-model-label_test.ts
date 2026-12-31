// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { entityPillLabel, formatAssistantModelLabel } from "@otk/client";

Deno.test("assistant model labels omit unknown and legacy empty attribution without a slash", () => {
  for (
    const model of [undefined, {}, { provider: "provider" }, {
      provider: "provider",
      model: "",
    }, { provider: "provider", model: " \t " }]
  ) {
    assertEquals(formatAssistantModelLabel(model), undefined);
  }
  assertEquals(
    formatAssistantModelLabel({ provider: "provider", model: "reported" }),
    "provider/reported",
  );
  assertEquals(formatAssistantModelLabel({ model: "reported" }), "reported");
  assertEquals(
    formatAssistantModelLabel({ provider: " ", model: " reported " }),
    "reported",
  );
  assertEquals(
    formatAssistantModelLabel({
      provider: " provider ",
      model: " reported ",
    }),
    "provider/reported",
  );
});

Deno.test("EntityPill omits blank or whitespace labels and formats model facts via formatAssistantModelLabel", async () => {
  assertEquals(entityPillLabel(undefined), undefined);
  assertEquals(entityPillLabel(""), undefined);
  assertEquals(entityPillLabel(" \t\n "), undefined);
  assertEquals(entityPillLabel("  build  "), "build");
  const source = await Deno.readTextFile(
    new URL("../components/EntityPill.tsx", import.meta.url),
  );
  assert(source.includes("entityPillLabel(title())"));
  assert(source.includes("formatAssistantModelLabel(facts().model)"));
  assertEquals(source.includes("{model().provider} / {model().model}"), false);
});
