// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/transcript.ts";
import { pick, rightClick } from "../../pages/menus.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import type { Page } from "@playwright/test";

async function replaceConversation(state: TestState, page: Page) {
  const source = await state.native<{ id: string }>("/session", "POST", {
    title: "Live work behind saved branch",
  });
  await openSession(state, page, source.id);
  await state.queue(["Earlier reply."]);
  await prompt(page, "Earlier prompt");
  await expect(page.locator(".otk-messages")).toContainText("Earlier reply.");
  const row = page.locator(`[data-session="${source.id}"]`);
  await expect(row).toHaveAttribute("data-status", "idle");
  await page.locator(".otk-user-bubble").focus();
  await page.locator('[data-message-command="prompt.revert"]').click();
  await page.getByRole("button", { name: "Confirm revert", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Restore conversation", exact: true }),
  ).toBeVisible();
  await state.queue(["Replacement reply."]);
  await prompt(page, "Replacement prompt");
  await expect(page.locator(".otk-messages")).toContainText(
    "Replacement reply.",
  );
  await expect(row.locator(".otk-status-light")).toHaveAttribute(
    "data-state",
    "none",
  );
  return row;
}

test.use({ profile: "revert-native" });
test("revert.saved-view-does-not-acknowledge-unseen-live-finishes", {
  tag: ["@revert", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const row = await replaceConversation(state, page);
  await rightClick(page, ".otk-messages");
  await pick(page, "Saved conversation copies (1)");
  await state.queue(["New live finish not yet read."]);
  await prompt(page, "Run in the live session while I read the earlier branch");
  await expect(row).toHaveAttribute("data-status", "idle");
  await expect(row.locator(".otk-status-light")).toHaveAttribute(
    "data-state",
    "finished",
  );
  await expect(page.locator('.otk-toast[data-kind="done"]')).toContainText(
    "Live work behind saved branch",
  );
  await expect(
    page.getByRole("region", { name: "Saved earlier branch", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", {
    name: "Back to live conversation",
    exact: true,
  }).click();
  await expect(page.locator(".otk-messages")).toContainText(
    "New live finish not yet read.",
  );
  await expect(row.locator(".otk-status-light")).toHaveAttribute(
    "data-state",
    "none",
  );
});

test("revert.saved-view-retires-the-live-paint-failure", {
  tag: ["@revert", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await replaceConversation(state, page);
  const live = page.locator(".otk-messages");
  const failed = page.getByText("Messages couldn't be shown", { exact: true });
  // Reproduce a real paint witness without touching the acquired live data.
  const fault = await page.addStyleTag({
    content:
      ".otk-message-flow [data-virtual-key] { display: none !important; }",
  });
  await expect(failed).toBeVisible();
  await rightClick(page, ".otk-messages");
  await pick(page, "Saved conversation copies (1)");
  const saved = page.getByRole("region", {
    name: "Saved earlier branch",
    exact: true,
  });
  await expect(saved).toContainText("Earlier reply.");
  await fault.evaluate((style) => style.parentNode!.removeChild(style));
  await saved.getByRole("button", {
    name: "Back to live conversation",
    exact: true,
  }).click();
  await expect(live.getByText("Replacement reply.", { exact: true }))
    .toBeInViewport();
  await expect(failed).toHaveCount(0);
});
