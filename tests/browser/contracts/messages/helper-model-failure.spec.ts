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
  const rows = page.locator(
    '[data-native-record="opencode-v2/synthetic"].is-error',
  );
  await expect(rows).toHaveCount(2);
  for (
    const [i, title] of [
      "Write lifetime regression coverage",
      "Implement owner-bound private teardown",
    ].entries()
  ) {
    const row = rows.nth(i);
    const error = row.locator(".otk-failure-content");
    await expect(error).toContainText(
      "Junior couldn't start in Dev agents: its OpenAI connection doesn't offer GPT-6.2 Sol.",
    );
    const heading = row.getByRole("button", { name: title, exact: true });
    await expect(heading).toHaveText(title);
    await expect(heading.getByRole("img", { name: "Failed" })).toBeVisible();
    await expect(error).not.toContainText("openai/gpt-6.2-sol");
    await expect(error).not.toContainText(/retry/i);
    await expect(error.getByRole("button", { name: "Details", exact: true }))
      .toHaveCount(0);
  }
  await expect(page.getByRole("button", { name: /^Open helper session/ }))
    .toHaveCount(2);
});
