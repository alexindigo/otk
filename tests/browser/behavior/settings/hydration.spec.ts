// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({ profile: "contract-menus-inbox" });

test("settings.sidebar-loading-shows-effective-server-values", {
  tag: ["@menus", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const welcomes: unknown[] = [];
  page.on("websocket", (socket) => {
    if (!new URL(socket.url()).pathname.endsWith("/ws")) return;
    socket.on("framereceived", ({ payload }) => {
      const frame = JSON.parse(payload.toString());
      if (frame.t === "welcome") welcomes.push(frame.hydrationSettings);
    });
  });
  await state.product("prefs.set", { key: "animationsOff", value: true });
  await page.goto(state.url);
  await expect(page.locator(".otk-welcome")).toBeVisible();
  await page.locator(".otk-settings-entry").click();

  const settings = page.getByRole("region", { name: "Settings", exact: true });
  const card = settings.locator('[data-settings-sidecar="local"]');
  const row = card.getByRole("paragraph").filter({
    hasText: /Sidebar\sloading/,
  });
  await expect(row).toBeVisible();
  await expect(row).toHaveText(
    "Sidebar loading: 10 recent sessions per project; 50 tasks per page. Configured on the server.",
  );
  await expect(
    row.locator("input, select, textarea, button, [contenteditable]"),
  )
    .toHaveCount(0);
  expect(welcomes[0]).toEqual({
    recentSessionsPerProject: 10,
    tasksPageSize: 50,
  });
  await row.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.fonts.ready);
  for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await expect(row).toBeInViewport();
    await info.attach(`${theme}-sidebar-loading-settings`, {
      body: await page.screenshot({ animations: "disabled" }),
      contentType: "image/png",
    });
  }
});
