// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openLatestWork, workPanel } from "../../pages/transcript.ts";
import { openSession } from "../../fixtures/wire.ts";
import { transcriptVisibility } from "../disclosure-contract.ts";
test.use({ profile: "contract-messages-disclosures" });
test("messages.disclosures-unmount-retain-choice-draft", {
  tag: ["@messages", "@contracts"],
}, async ({ isolatedState: state, page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSession(state, page, "tstv1-otk");
  const strip = page.locator(".otk-work-strip");
  await expect(strip).toBeVisible();
  await expect(workPanel(page)).toHaveCount(0);
  await openLatestWork(page);
  const toggle = page.locator(".otk-tool-toggle");
  await expect(toggle).toBeAttached();
  await expect(page.locator(".otk-tool-body .otk-code")).toHaveCount(0);
  await toggle.click();
  await expect(page.locator(".otk-code")).toContainText("foldedSecret");
  await toggle.click();
  await expect(page.locator(".otk-tool-body")).toHaveCount(0);
  const sessions = page.getByRole("tab", { name: "Sessions", exact: true });
  await sessions.click();
  await expect(workPanel(page)).toHaveCount(0);
  await openLatestWork(page);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await promptBox(page).fill("Keep the disclosure draft");
  await transcriptVisibility(page, false);
  await expect(page.locator(".otk-message,.otk-code")).toHaveCount(0);
  await transcriptVisibility(page, true);
  await expectPrompt(promptBox(page), "Keep the disclosure draft");
  await openLatestWork(page);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expectPrompt(promptBox(page), "Keep the disclosure draft");
});
