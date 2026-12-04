// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({ profile: "contract-sessions-program-owners" });

test("sessions.programs-owner-fixture", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ page, isolatedState: state }) => {
  await state.product("layout.patch", { leftCollapsed: false });
  await state.product("programs.auto", { value: true });
  await page.goto(state.url);
  const heading = (name: string) =>
    page.locator(".otk-section-name").filter({
      hasText: new RegExp(`^${name}$`),
    });
  await expect(heading("primary-owner")).toBeVisible();
  await expect(heading("foreign-owner")).toBeVisible();
});
