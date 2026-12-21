// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({ profile: "contract-messages-public-ui" });
test("attention.toast-text-actions-only-show-owner-help", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await page.goto(`${state.url}/?shared-controls`);
  await page.getByRole("button", { name: "Show action descriptions" }).click();
  const toast = page.locator('[data-note="fixture-action-help"]');
  const keep = toast.getByRole("button", { name: "Keep", exact: true });
  const archive = toast.getByRole("button", { name: "Archive", exact: true });
  await expect(keep).toBeVisible();
  await expect(keep).not.toHaveAttribute("aria-description", /.+/);
  await expect(archive).toHaveAttribute(
    "aria-description",
    "Keep a read-only copy.",
  );
});
test("attention.public-own-answer-resizes-after-collapse-remount-and-shrinks", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await page.goto(`${state.url}/?shared-controls`);
  await page.locator("[data-dark]").click();
  const answer = page.locator("textarea[name=question-answer]");
  const text = Array.from(
    { length: 6 },
    (_, n) => `Restored answer line ${n + 1}`,
  ).join("\n");
  await answer.fill(text);
  await page.getByRole("button", { name: "Hide the question", exact: true })
    .click();
  await page.getByRole("button", { name: "Show the question", exact: true })
    .click();
  await page.locator("[data-remount]").click();
  await expect(answer).toHaveCount(0);
  await page.locator("[data-remount]").click();
  await expect(answer).toHaveValue(text);
  await expect.poll(() =>
    answer.evaluate((e) => e.clientHeight >= e.scrollHeight - 1)
  ).toBe(true);
  await answer.fill("Short answer");
  // Native themed field padding is intentional; the answer still shrinks to one content line.
  await expect.poll(() =>
    answer.evaluate((e) => {
      const style = getComputedStyle(e);
      return e.clientHeight - parseFloat(style.paddingTop) -
        parseFloat(style.paddingBottom);
    })
  )
    .toBeLessThanOrEqual(24);
});
