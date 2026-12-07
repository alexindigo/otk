// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { deliveryNoticeAction } from "../../pages/delivery-notice.ts";

test.use({ profile: "contract-visual-styles" });

const themes = ["otk-dark", "otk-light", "otk-light-stone"] as const;

// Addendum 1: commands, skills and shell commands are ledger records with
// the prompt's own bubble, in every state a Send can show.
test("visual.composer-sends-share-the-prompt-bubble-in-every-state", {
  tag: ["@visual", "@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  await page.goto(`${state.url}/?scene=uiconv&surface=composer-sends`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  for (const theme of themes) {
    await page.evaluate(`styleTest.theme(${JSON.stringify(theme)})`);
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.evaluate(() => document.fonts.ready);
    for (const kind of ["command", "shell"]) {
      const scene = (name: string) =>
        page.locator(`[data-send-scene="${kind}:${name}"]`);
      for (const bubble of await scene("Sending").all()) {
        await expect(bubble.locator(".otk-send-meta")).toHaveText(
          "Sending to OTK",
        );
        await expect(bubble).not.toContainText("Not sent");
      }
      for (const bubble of await scene("Not sent").all()) {
        await expect(bubble).toContainText("Not sent: OTK is not connected");
        // Packet 1 addendum 2: its input comes back with Edit.
        await expect(await deliveryNoticeAction(bubble, "Edit")).toBeVisible();
        await page.keyboard.press("Escape");
      }
      for (const bubble of await scene("Started").all()) {
        // Axiom 4: a started send shows no delivery label.
        await expect(bubble.locator(".otk-send-meta")).toHaveCount(0);
        await expect(bubble).not.toContainText("Not sent");
      }
    }
    await page.locator("[data-composer-sends]").screenshot({
      path: info.outputPath(`composer-sends-${theme}.png`),
    });
  }
});
