// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";

test.use({ profile: "contract-messages-helper-model" });

test("messages.helper-model-failure-scene", {
  tag: ["@contracts", "@messages"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await state.product("prefs.set", { key: "expandDelegation", value: true });
  await openSession(state, page, "tstv1-otk", {
    rightCollapsed: true,
    leftCollapsed: true,
  });
  const rows = page.locator(
    '[data-native-record="opencode-v2/synthetic"].is-error',
  );
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Write lifetime regression coverage");
  await expect(rows.nth(1)).toContainText(
    "Implement owner-bound private teardown",
  );
  for (
    const [name, theme] of [
      ["dark", "otk-dark"],
      ["linen", "otk-light"],
      ["stone", "otk-light-stone"],
    ]
  ) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await info.attach(`helper-model-${name}`, {
      body: await page.screenshot({ animations: "disabled" }),
      contentType: "image/png",
    });
  }
});
