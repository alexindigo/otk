// SPDX-License-Identifier: LGPL-3.0-only
import { expectOtkNotice } from "../../pages/otk-notice.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";
import {
  expectNoticeGeometry,
  noticeGeometry,
} from "../../pages/notice-geometry.ts";

test.use({ profile: "contract-rpc" });
test("transport.rpc-feedback-ownership", {
  tag: ["@transport", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  let corrupt = false;
  const frames = await wire(page, (frame) => {
    if (!corrupt || frame.t !== "request") return frame;
    if (frame.method === "layout.patch") {
      return { ...frame, params: { leftWidth: "invalid" } };
    }
    if (frame.method === "prefs.set") {
      return {
        ...frame,
        params: { key: frame.params!.key, value: { invalid: true } },
      };
    }
    return frame;
  });
  await page.goto(`${state.url}/#/local/tstv1-otk`);
  await expect(
    page.getByRole("button", { name: "Collapse projects", exact: true }),
  ).toBeVisible();
  corrupt = true;
  await page.getByRole("button", { name: "Collapse projects", exact: true })
    .click();
  const layout = await expectOtkNotice(page, {
    title: "Saving layout failed",
    kind: "error",
    lifetime: "sticky",
  });
  const display = page.getByRole("button", {
    name: "Display options",
    exact: true,
  });
  await display.click();
  // D21 removed the clock toggle; D87 moves rejected writes to notifications.
  await expect(page.locator('.otk-display-menu input[name="timestamps"]'))
    .toHaveCount(0);
  const thinking = page.locator('.otk-display-menu input[name="thinking"]');
  await expect(thinking).toBeInViewport();
  await thinking.scrollIntoViewIfNeeded();
  const before = await noticeGeometry(page, [
    ".otk-display-menu :popover-open .otk-display-preferences",
    ".otk-project-tabs",
    ".otk-messages",
    ".otk-composer",
  ]);
  await thinking.click();
  await expect(
    page.locator(".otk-toast-title").filter({ hasText: "Saving failed" }),
  ).toBeVisible();
  await expectNoticeGeometry(page, before);
  await expect(page.locator(".otk-display-menu [role=alert]")).toHaveCount(0);
  // The Display popover is in the top layer and can cover the toast's
  // Details trigger. Observe in-place feedback before closing it normally.
  await display.click();
  await expect(display).toHaveAttribute("aria-expanded", "false");
  const preference = await expectOtkNotice(page, {
    title: "Saving failed",
    kind: "error",
    lifetime: "sticky",
    reason: "Invalid preference key or value",
  });
  await expect(
    page.getByText("Display preferences unavailable", { exact: true }),
  ).toHaveCount(0);
  await expect(layout.card).toBeVisible();
  await expect(preference.card).toBeVisible();
  frames.fault({
    t: "error",
    code: "fixture",
    message: "Unsolicited protocol failure",
  });
  await expectOtkNotice(page, {
    title: /failed$/,
    kind: "error",
    lifetime: "sticky",
    text: "Unsolicited protocol failure",
    reason: "Unsolicited protocol failure",
  });
});
