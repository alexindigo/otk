// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { formatAssistantModelLabel } from "@otk/client";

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
