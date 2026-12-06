// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({ profile: "contract-visual-styles" });

const themes = ["otk-dark", "otk-light", "otk-light-stone"] as const;

// Plan decision 3 and addendum 2: a cause is one notice. Several sessions
// share it as one card; their names are listed, and unnamed sessions are
// counted by the card's place without another sentence. The reason agrees
// with the count, no repeat line restates the place, and Details adds each
// session's diagnostic ID.
test("visual.notice-causes-one-card-per-cause", {
  tag: ["@visual", "@attention", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  await page.goto(`${state.url}/?scene=notice-causes`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const card = (text: string) =>
    page.locator(".otk-toast").filter({ hasText: text });
  for (const theme of themes) {
    await page.evaluate(`styleTest.theme(${JSON.stringify(theme)})`);
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.evaluate(() => document.fonts.ready);
    await expect(page.locator(".otk-toast")).toHaveCount(3);
    await expect(card("Alpha")).toContainText(
      "Affects 3 sessions: Alpha, Beta, Gamma.",
    );
    await expect(card("Alpha")).toContainText("3 sessions");
    await expect(card("Alpha")).toContainText(
      "Those sessions are no longer available.",
    );
    await expect(
      page.locator(".otk-toast").filter({ hasText: "identical failures" }),
    ).toHaveCount(0);
    const unnamed = page.locator(".otk-toast").filter({
      hasNotText: "Alpha",
    }).filter({ hasNotText: "Release notes" });
    await expect(unnamed).toHaveCount(1);
    await expect(unnamed).toContainText("3 sessions");
    await expect(unnamed).not.toContainText("Affects");
    await expect(card("Release notes")).not.toContainText("Affects");
    await expect(card("Release notes")).toContainText(
      "That session is no longer available.",
    );
    // Toasts paint in their own layer, outside the scene's box.
    await page.getByRole("region", { name: "Notifications" }).screenshot({
      path: info.outputPath(`notice-causes-${theme}.png`),
    });
  }
  // After every capture, so its focus ring is not in a scene: Details adds
  // each session's diagnostic ID, which the card does not show.
  await card("Alpha").getByRole("button", { name: "Details" }).click();
  await expect(page.locator(".otk-toast-details")).toContainText(
    "Diagnostic IDs: Alpha: named-opcv2-ses_named0",
  );
});
