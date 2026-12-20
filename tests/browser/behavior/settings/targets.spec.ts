// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator, Page } from "@playwright/test";
import { join } from "node:path";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";

test.use({ profile: "project-settings" });

async function selectLibvirtProvider(page: Page, form: Locator) {
  const provider = form.getByRole("button", { name: /^Provider:/ });
  await expect(provider).toBeVisible();
  await provider.click();
  await page.getByRole("option", { name: /^Libvirt VM \(Local \/ LAN\)/ })
    .click();
}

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

  // Add a target live using dynamically rendered provider fields.
  const formSection = targets.getByRole("region", {
    name: "Add target",
    exact: true,
  });
  await selectLibvirtProvider(page, formSection);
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

  // Edit the target live: Provider select must be disabled (static, not interactive trigger),
  // and enabling only snapshot list must stay narrow across subsequent label-only edits.
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  const editSection = targets.getByRole("region", {
    name: "Edit target",
    exact: true,
  });
  await expect(editSection).toBeVisible();
  await expect(editSection.getByRole("button", { name: /^Provider:/ }))
    .toHaveCount(0);
  await editSection.getByLabel("Label").fill("iput Dev VM");
  const snapList = editSection.getByRole("switch", {
    name: "Allow snapshot list",
    exact: true,
  });
  const snapCreate = editSection.getByRole("switch", {
    name: "Allow snapshot create",
    exact: true,
  });
  await snapList.check();
  await expect(snapList).toBeChecked();
  await expect(snapCreate).not.toBeChecked();
  await editSection.getByRole("button", { name: "Save target", exact: true })
    .click();
  await expect(row).toContainText("iput Dev VM");
  await expect(row).toContainText("snapshots (list)");
  await expect(page.locator('[data-note][data-kind="error"]')).toHaveCount(0);

  // Reopen Edit and perform a label-only edit: unlisted snapshot flags MUST stay off.
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(editSection).toBeVisible();
  await expect(snapList).toBeChecked();
  await expect(snapCreate).not.toBeChecked();
  await editSection.getByLabel("Label").fill("iput Dev VM 2");
  await editSection.getByRole("button", { name: "Save target", exact: true })
    .click();
  await expect(row).toContainText("iput Dev VM 2");
  await expect(row).toContainText("snapshots (list)");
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

test.describe("discovered targets", () => {
  test.use({ profile: "messages-private-home" });

  test("settings.targets-discovered-presets", {
    tag: ["@menus", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const files: Record<string, string> = {};
    for (const name of ["demo-base", "other-base"]) {
      const path = `vms/demo/bases/${name}`;
      files[`${path}/base-manifest.json`] = Buffer.from(
        JSON.stringify({ schema: 1, kind: "ark-directory-base", name }),
      ).toString("base64");
      files[`${path}/domain.xml`] = Buffer.from("<domain/>").toString("base64");
    }
    const { home } = await state.controller.call<{ home: string }>(
      "writeHomeFiles",
      { lease: state.lease.lease, files },
    );
    const discovered = await state.product("targets.discover", {
      provider: "libvirt-local",
    });
    expect(discovered.presets.map((preset) => preset.id)).toEqual([
      "ark-demo-base-pool",
      "ark-other-base-pool",
    ]);
    const session = await seed(state, "Discovered compute targets");
    const stream = await wire(page);
    await openSession(state, page, session.id, {
      leftCollapsed: false,
      rightCollapsed: true,
    });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const targets = page.getByRole("region", { name: "Targets", exact: true });
    const add = targets.getByRole("region", {
      name: "Add target",
      exact: true,
    });
    await selectLibvirtProvider(page, add);
    await expect.poll(() =>
      stream.sent.find(({ frame }) =>
        frame.method === "targets.discover" &&
        frame.params?.provider === "libvirt-local"
      )?.frame.params
    ).toEqual({ provider: "libvirt-local" });

    const available = add.getByRole("button", { name: /^Available target:/ });
    await expect(available).toHaveAccessibleName(
      /^Available target: demo-base \(Pool\)/,
    );
    await expect(add.getByLabel("Target ID")).toHaveCount(0);
    await expect(add.getByLabel("Guest workspace")).toHaveCount(0);
    await expect(add.getByRole("group", { name: "Capabilities" })).toHaveCount(
      0,
    );
    await add.getByRole("button", { name: "Custom", exact: true }).click();
    await expect(add.getByLabel("Target ID")).toHaveValue("ark-demo-base-pool");
    await expect(add.getByLabel("Label", { exact: true })).toHaveValue(
      "demo-base (Pool)",
    );
    await expect(add.getByLabel("Guest workspace")).toHaveValue(
      "/home/tester/work",
    );
    await expect(add.getByLabel("Base VM domain")).toHaveValue(
      `${home}/vms/demo/bases/demo-base`,
    );
    await expect(add.getByRole("group", { name: "Capabilities" }))
      .toBeVisible();

    await available.click();
    await page.getByRole("option", { name: /^demo-base \(Pool\)/ }).click();
    await expect(add.getByLabel("Target ID")).toHaveCount(0);
    await add.getByRole("button", { name: "Add target", exact: true }).click();
    await expect(targets.locator('[data-target-row="ark-demo-base-pool"]'))
      .toContainText("demo-base (Pool)");
    await expect(available).toHaveAccessibleName(
      /^Available target: other-base \(Pool\)/,
    );
    await available.click();
    await expect(page.getByRole("option", { name: /^other-base \(Pool\)/ }))
      .toBeVisible();
    await expect(page.getByRole("option", { name: /^demo-base \(Pool\)/ }))
      .toHaveCount(0);
    expect(
      stream.sent.filter(({ frame }) =>
        frame.method === "targets.discover" &&
        frame.params?.provider === "libvirt-local"
      ),
    ).toHaveLength(1);
  });
});
