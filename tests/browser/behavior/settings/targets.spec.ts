// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "node:path";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";

test.use({ profile: "project-settings" });

test("settings.targets-live-management", {
  tag: ["@menus", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 1440, height: 980 });
  const session = await seed(state, "Compute targets settings");
  await state.product("programs.create", { name: "iput" });
  await openSession(state, page, session.id, {
    leftCollapsed: false,
    rightCollapsed: true,
  });

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const targets = page.getByRole("region", { name: "Targets", exact: true });
  await expect(targets.getByRole("heading", { name: "Targets", exact: true }))
    .toBeVisible();
  await expect(targets.getByText("No compute targets configured."))
    .toBeVisible();

  // Add a target live without restarting OTK or containers.
  const formSection = targets.getByRole("region", {
    name: "Add target",
    exact: true,
  });
  await formSection.getByLabel("Target ID").fill("iput");
  await formSection.getByLabel("Label").fill("iput VM");
  await formSection.getByLabel("VM domain").fill("arch-iput");
  await formSection.getByLabel("Guest workspace").fill("/home/tester/iput");
  await formSection.getByRole("button", { name: "Add target", exact: true })
    .click();

  const row = targets.locator('[data-target-row="iput"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText("iput VM");
  await expect(row).toContainText("arch-iput");
  await expect(row).toContainText("/home/tester/iput");

  // Edit the target live.
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  const editSection = targets.getByRole("region", {
    name: "Edit target",
    exact: true,
  });
  await expect(editSection).toBeVisible();
  await editSection.getByLabel("Label").fill("iput Dev VM");
  await editSection.getByRole("switch", {
    name: "Allow snapshots",
    exact: true,
  }).check();
  await editSection.getByRole("button", { name: "Save target", exact: true })
    .click();
  await expect(row).toContainText("iput Dev VM");
  await expect(row).toContainText("snapshots");
  await expect(page.locator('[data-note][data-kind="error"]')).toHaveCount(0);

  // Toggle container scope grant ON live.
  const programGrant = row.getByRole("switch", {
    name: "Program: iput",
    exact: true,
  });
  await programGrant.check();
  await expect(programGrant).toBeChecked();

  // Optional dark + linen full screenshots when requested for visual review.
  const shotDir = process.env.OTK_TARGETS_SHOT_DIR;
  if (shotDir) {
    await targets.scrollIntoViewIfNeeded();
    for (
      const [theme, label] of [
        ["otk-dark", "dark"],
        ["otk-light", "linen"],
      ] as const
    ) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await page.evaluate(() => document.fonts.ready);
      await targets.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: join(shotDir, `settings-targets-${label}.png`),
        animations: "disabled",
        caret: "hide",
      });
    }
  } else {
    await page.screenshot({ path: info.outputPath("settings-targets.png") });
  }

  // Toggle grant OFF live.
  await programGrant.uncheck();
  await expect(programGrant).not.toBeChecked();

  // Remove target live (never destroys underlying VM).
  await row.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(row).toHaveCount(0);
  await expect(targets.getByText("No compute targets configured."))
    .toBeVisible();
  await expect(page.locator('[data-note][data-kind="error"]')).toHaveCount(0);
});
