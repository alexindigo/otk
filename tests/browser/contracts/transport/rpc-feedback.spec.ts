// SPDX-License-Identifier: LGPL-3.0-only
import { expectOtkNotice } from "../../pages/otk-notice.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";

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
  await page.getByRole("button", { name: "Display options", exact: true })
    .click();
  // D21 removed the clock toggle; D87 moves rejected writes to notifications.
  await expect(page.locator('.otk-display-menu input[name="timestamps"]'))
    .toHaveCount(0);
  await page.locator('.otk-display-menu input[name="thinking"]').click();
  const preference = await expectOtkNotice(page, {
    title: "Saving failed",
    kind: "error",
    lifetime: "sticky",
    reason: /OTK has no further details|invalid/i,
  });
  await expect(page.locator(".otk-display-menu [role=alert]")).toHaveCount(0);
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
