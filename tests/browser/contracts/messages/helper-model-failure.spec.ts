// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";

test.use({ profile: "contract-messages-helper-model" });

test("messages.helper-model-failures-count-only-helpers-that-could-not-start", {
  tag: ["@contracts", "@messages"],
}, async ({ isolatedState: state, page }) => {
  await state.product("prefs.set", { key: "expandDelegation", value: true });
  await openSession(state, page, "tstv1-otk", {
    rightCollapsed: true,
    leftCollapsed: true,
  });
  const interval = page.locator(".otk-record-group-heading");
  await expect(interval.first()).toHaveText("2 helpers couldn't start");
  const errors = page.locator(
    ".otk-native-record.is-error .otk-failure-content",
  );
  await expect(errors).toHaveCount(2);
  for (const error of await errors.all()) {
    await expect(error).toContainText("Junior couldn't start");
    await expect(error).toContainText("doesn't offer the assigned model");
    await expect(error).not.toContainText("openai/gpt-6.2-sol");
    await expect(error).not.toContainText(/retry/i);
    await expect(error.getByRole("button", { name: "Details", exact: true }))
      .toHaveCount(0);
  }
  await expect(page.getByRole("button", { name: /^Open helper session/ }))
    .toHaveCount(2);
});
