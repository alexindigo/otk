// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectOrderFrame } from "@otk/protocol";
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { openSession, wire } from "../fixtures/wire.ts";

test.use({ profile: "messages-private-home" });

test("settings.execution-merge-opens-surviving-project", {
  tag: ["@menus", "@sessions"],
}, async ({ isolatedState: state, page }) => {
  const { session } = await state.product("tasks.createSession", {
    directory: state.directory,
  });
  const stream = await wire(page);
  await openSession(state, page, session.id);
  const order = stream.received.filter(({ t }) => t === "projects.order").at(
    -1,
  ) as ProjectOrderFrame | undefined;
  expect(order).toBeDefined();
  const project = order!.projects.find(({ directories }) =>
    directories.includes(state.directory)
  )!;
  stream.fault({
    t: "execution.conflict",
    survivor: project.id,
    retired: "retired-fixture-project",
    directory: state.directory,
    survivorName: "Active project",
    retiredName: "Retired project",
    kept: { mode: "inherit" },
    discarded: { mode: "host" },
  });
  const toast = page.locator(".otk-toast").filter({
    hasText: "Merged Retired project into Active project",
  });
  await expect(toast).toHaveCount(1);
  for (const theme of ["otk-light", "otk-light-stone", "otk-dark"]) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await expect(
      toast.getByRole("button", { name: "Project settings", exact: true }),
    ).toBeVisible();
  }
  await toast.getByRole("button", { name: "Project settings", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: /^Project settings:/ });
  await expect(dialog.getByRole("region", { name: "Execution", exact: true }))
    .toBeVisible();
  await expect(
    dialog.getByRole("button", {
      name: /^New sessions run on: Same as program/,
    }),
  ).toBeVisible();
});

test(
  "settings.project-execution-draft",
  { tag: ["@menus", "@sessions"] },
  async ({ isolatedState: state, page }, info) => {
    const { session } = await state.product("tasks.createSession", {
      directory: state.directory,
    });
    const stream = await wire(page);
    await openSession(state, page, session.id);
    await page.locator(".otk-project-chip-trigger").click();
    await page.getByRole("menuitem", { name: "Edit project", exact: true })
      .click();
    const section = page.getByRole("region", {
      name: "Execution",
      exact: true,
    });
    const rows = section.getByRole("rowheader");
    await expect(rows).toHaveText(["This project", "Other"]);
    await expect(section.getByText("In effect", { exact: true })).toBeVisible();
    const save = section.getByRole("button", { name: "Save execution" });
    await expect(save).toBeDisabled();
    await section.getByRole("button", { name: /Same as program/ }).click();
    await page.getByText("Host", { exact: true }).last().click();
    await expect(section.getByText("Unsaved.")).toBeVisible();
    if (process.env.OTK_CAPTURE_MH17 === "1") {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: info.outputPath("execution-dark.png"),
        animations: "disabled",
      });
    }
    await save.click();
    await expect(section.getByText("Overridden by this project")).toBeVisible();
    await expect(section.getByText("Saved", { exact: true })).toBeVisible();
    const setting = stream.sent.find(({ frame }) =>
      frame.method === "execution.set"
    )?.frame.params;
    expect(setting).toMatchObject({
      scope: { kind: "project", id: expect.any(String) },
      mode: "host",
    });
  },
);
