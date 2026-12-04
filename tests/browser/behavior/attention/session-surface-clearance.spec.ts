// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator, Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/transcript.ts";

async function trustedClick(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  const { x, y, width, height } = (await target.boundingBox())!;
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.click(x + width / 2, y + height / 2);
}

test.describe("composer surfaces", () => {
  test.use({ profile: "contract-sessions-hierarchy" });
  test("attention.open-composer-surface-leaves-toast-details-reachable", {
    tag: ["@attention", "@composer", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const frames = await wire(page);
    await state.product("tasks.create", {
      directory: state.directory,
      name: "Review helper results",
      sessions: ["tstv1-otk"],
    });
    await openSession(state, page, "tstv1-otk");
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "hold",
      target: "helper-review",
    });
    await page.getByRole("button", { name: /^Subagents:.*4 finished/ }).click();
    const menu = page.getByRole("menu", { name: "Subagents", exact: true });
    await expect(menu).toBeVisible();
    frames.fault({
      t: "error",
      code: "fixture-dock",
      message: "A request failed while the subagents menu was open.",
    });
    const toast = page.locator(".otk-toast").filter({
      hasText: "A request failed while the subagents menu was open.",
    });
    await expect(toast).toBeVisible();
    await expect(menu).toBeVisible();
    await page.screenshot({ path: info.outputPath("dock-and-toast.png") });
    await trustedClick(page, toast.getByRole("button", { name: "Details" }));
    await expect(page.locator(".otk-toast-details:visible")).toContainText(
      "A request failed while the subagents menu was open.",
    );
  });
});

test.describe("transcript surfaces", () => {
  test.use({ profile: "revert-native" });
  test("attention.transcript-toast-leaves-inline-confirmation-reachable", {
    tag: ["@attention", "@messages", "@revert", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const frames = await wire(page);
    const source = await state.native<{ id: string }>("/session", "POST", {
      title: "Confirmation beside notifications",
    });
    await openSession(state, page, source.id);
    await state.queue(["Live history survives."]);
    await prompt(page, "Keep live history");
    await expect(page.locator(".otk-messages")).toContainText(
      "Live history survives.",
    );
    await page.locator(".otk-user-bubble").focus();
    await page.locator('[data-message-command="prompt.revert"]').click();
    const confirm = page.getByRole("button", {
      name: "Confirm revert",
      exact: true,
    });
    await expect(confirm).toBeVisible();
    for (let n = 1; n <= 3; n++) {
      frames.fault({
        t: "error",
        code: `fixture-confirm-${n}`,
        message: `Request ${n} is still awaiting a decision.`,
      });
    }
    const toast = page.locator(".otk-toast").filter({
      hasText: "Request 3 is still awaiting a decision.",
    });
    await expect(toast).toBeVisible();
    await confirm.scrollIntoViewIfNeeded();
    const host = await page.getByRole("region", { name: "Notifications" })
      .boundingBox();
    const transcript = await page.getByRole("region", { name: "Transcript" })
      .boundingBox();
    expect(host!.y + host!.height, "notifications occupy their own track")
      .toBeLessThanOrEqual(transcript!.y);
    await page.screenshot({ path: info.outputPath("confirm-and-toast.png") });
    await trustedClick(page, confirm);
    await expect(page.getByRole("button", { name: "Restore conversation" }))
      .toBeVisible();
    await expect(toast).toBeVisible();
  });
});
