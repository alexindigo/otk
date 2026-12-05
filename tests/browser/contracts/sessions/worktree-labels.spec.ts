// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({ profile: "contract-visual-canon" });

test("projects.worktree-distinguishing-labels", {
  tag: ["@sessions", "@contracts"],
}, async ({ isolatedState: state, page }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  const paths = await state.controller.call<string[]>("scenario", {
    lease: state.lease.lease,
    action: "seed-visual-worktrees",
  });
  expect(paths).toHaveLength(3);
  await state.product("layout.patch", {
    leftCollapsed: false,
    leftWidth: 200,
    rightCollapsed: true,
  });
  await state.product("layout.project", {
    sidecarId: "local",
    directory: state.directory,
    collapsed: true,
  });
  await page.goto(`${state.url}/#/local/tstv1-otk`);
  const sidebar = page.getByRole("complementary", { name: "Projects" });
  const toggle = sidebar.getByRole("button", { name: "Worktrees in otk" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(sidebar.locator(
    `[data-project=${JSON.stringify(state.directory)}] [data-row-title]`,
  )).toHaveText("otk");

  const expected = [
    "backup-helpers.pre-release-20261031",
    "catalog-refresh.pre-release-20261031",
    "storage-audit.pre-release-20261031",
  ];
  for (const [i, path] of paths.entries()) {
    const row = sidebar.locator(`[data-project=${JSON.stringify(path)}]`);
    const open = row.locator(".otk-project-open");
    const label = open.locator("[data-row-title]");
    await expect(label).toBeVisible();
    await expect.soft(label).toHaveText(expected[i]);
    await open.hover();
    const tooltip = page.getByRole("tooltip");
    await expect.soft(tooltip).toContainText(path.split("/").at(-1)!);
    await expect.soft(tooltip).toContainText(path);
    await page.mouse.move(0, 0);
    await expect(tooltip).toBeHidden();
  }
});
