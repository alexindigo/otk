// SPDX-License-Identifier: LGPL-3.0-only
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { ProgramsFrame, ProjectOrderFrame } from "@otk/protocol";
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { wire } from "../fixtures/wire.ts";

test("sessions.settings-auto-programs", { tag: ["@sessions"] }, async (
  { isolatedState: state, page },
  info,
) => {
  const git = (...args: string[]) =>
    promisify(execFile)("git", ["-C", state.directory, ...args]);
  await git(
    "-c",
    "user.name=OTK Fixture",
    "-c",
    "user.email=fixture@otk.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "Program settings fixture",
  );
  await git(
    "remote",
    "add",
    "origin",
    "https://github.com/fixture-org/proj.git",
  );
  for (const target of ["native", "sidecar"] as const) {
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target,
    });
  }
  await state.product("projects.add", { directory: state.directory });
  const manual = await state.product("programs.create", { name: "Manual" });
  await state.product("prefs.set", { key: "animationsOff", value: true });
  await state.product("layout.patch", { leftCollapsed: false });

  const stream = await wire(page);
  const frame = () =>
    stream.received.filter((item) => item.t === "programs").at(-1) as
      | ProgramsFrame
      | undefined;
  const listed = () => frame()?.programs.map(({ name }) => name);
  const program = (id: string) =>
    page.locator(`[data-program=${JSON.stringify(id)}]`);
  const manualLabel = program(manual.id);
  await page.goto(state.url);
  await expect.poll(listed).toEqual(["Manual"]);
  // Prove the sidebar has loaded the project and program list before checking Manual is hidden.
  const projectRow = page.locator(
    `.otk-project-row[data-project=${JSON.stringify(state.directory)}]`,
  );
  await expect(projectRow).toBeVisible();
  await projectRow.getByRole("button", { name: /^Project menu for / }).click();
  await page.getByRole("menuitem", { name: "Move to program..." }).click();
  await expect(page.getByRole("option", { name: /Manual/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(manualLabel).toHaveCount(0);
  await page.locator(".otk-settings-entry").click();
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  const label = "Auto group programs by owner";
  const toggle = settings.getByRole("switch", { name: label });
  const toggleRow = settings.locator("label").filter({
    has: page.getByRole("switch", { name: label }),
  });
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAccessibleDescription(
    /same owner or organization.*always wins/,
  );
  await expect(toggle).not.toHaveAccessibleDescription(/marked Auto/);
  await expect(toggle).not.toBeChecked();
  stream.hold((item) => item.t === "programs" && item.auto === true);
  await toggle.click();
  await expect.poll(listed).toEqual(["Manual", "fixture-org"]);
  await expect(toggle).toBeChecked();
  await expect(toggleRow).toHaveAttribute("aria-busy", "true");
  stream.release();
  await expect(toggle).toBeChecked();
  await expect(toggleRow).not.toHaveAttribute("aria-busy", "true");
  const auto = frame()!.programs[1];
  const autoLabel = program(auto.id);
  await expect(autoLabel).toBeVisible();
  await expect(autoLabel).toContainText("fixture-org");
  await expect(manualLabel).toHaveCount(0);
  expect(auto).toMatchObject({ origin: "auto", owner: "fixture-org" });
  expect(Object.values(frame()!.members)).toContainEqual({
    program: auto.id,
    by: "auto",
  });

  // A restarted sidecar must publish the flag and programs again from disk.
  await state.controller.call("restart", {
    lease: state.lease.lease,
    target: "sidecar",
  });
  stream.received.length = 0;
  await page.reload();
  await expect.poll(listed).toEqual(["Manual", "fixture-org"]);
  if (!(await settings.isVisible())) {
    await page.locator(".otk-settings-entry").click();
  }
  await expect(toggle).toBeChecked();
  expect(frame()!.programs[0].id).toBe(manual.id);
  expect(frame()!.programs[1].id).toBe(auto.id);

  if (process.env.OTK_CAPTURE_PROGRAM_SETTINGS === "1") {
    for (
      const [name, theme] of [
        ["dark", "otk-dark"],
        ["linen", "otk-light"],
        ["stone", "otk-light-stone"],
      ]
    ) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await toggle.evaluate((node) => node.scrollIntoView({ block: "center" }));
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: info.outputPath(`${name}.png`) });
    }
  }

  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect.poll(listed).toEqual(["Manual"]);
  await expect(autoLabel).toHaveCount(0);
  await expect(manualLabel).toHaveCount(0);
  expect(Object.values(frame()!.members)).not.toContainEqual({
    program: auto.id,
    by: "auto",
  });

  // At phone widths the expanded project list takes the viewport. Use
  // the collapsed rail so the measurement is of the visible Settings page.
  await state.product("layout.patch", { leftCollapsed: true });
  await expect(page.locator("[data-left-collapsed]")).toHaveAttribute(
    "data-left-collapsed",
    "true",
  );
  await page.setViewportSize({ width: 390, height: 800 });
  const text = settings.getByText(label, { exact: true });
  await text.scrollIntoViewIfNeeded();
  await expect(text).toBeInViewport();
  expect(
    await text.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getClientRects().length;
    }),
  ).toBe(1);
});

test("sessions.program-header-add-project-creates-and-assigns-folder", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const parent = state.directory + "/program-projects";
  const directory = parent + "/release-tools";
  await state.product("projects.templates", {
    templates: [`${parent}/{project}`],
  });
  await state.product("layout.patch", { leftCollapsed: false });

  const stream = await wire(page);
  await page.goto(state.url);
  await page.locator(".otk-inbox-scroll").click({
    button: "right",
    position: { x: 45, y: 420 },
  });
  await page.getByRole("menuitem", { name: "New program" }).click();
  const programEditor = page.getByRole("textbox", { name: "New program" });
  await programEditor.fill("Release");
  await programEditor.press("Enter");
  const header = page.locator(".otk-section-label").filter({
    hasText: "Release",
  });
  await expect(header).toBeVisible();
  await expect(header).not.toHaveAttribute("data-program", /^pending:/);
  const programID = (await header.getAttribute("data-program"))!;
  const plus = header.getByRole("button", { name: "Add project to Release" });
  const more = header.getByRole("button", { name: "Program menu for Release" });
  await header.hover();
  await expect(plus).toBeVisible();
  await expect(more).toBeVisible();
  const [labelBox, plusBox, moreBox] = await Promise.all([
    header.boundingBox(),
    plus.boundingBox(),
    more.boundingBox(),
  ]);
  expect(plusBox!.x + plusBox!.width).toBeLessThanOrEqual(moreBox!.x + 0.5);
  expect(Math.abs(moreBox!.x + moreBox!.width - labelBox!.x - labelBox!.width))
    .toBeLessThanOrEqual(0.5);
  expect(
    Math.abs(
      plusBox!.y + plusBox!.height / 2 - moreBox!.y - moreBox!.height / 2,
    ),
  )
    .toBeLessThanOrEqual(0.5);

  await plus.click();
  const dialog = page.getByRole("dialog", {
    name: "Add project to Release",
    exact: true,
  });
  await dialog.getByRole("textbox", { name: "Project name" }).fill(
    "release-tools",
  );
  await expect(dialog.getByText(directory, { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Add project", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  expect((await stat(directory)).isDirectory()).toBe(true);
  const group = page.locator(".otk-program-group").filter({ has: header });
  await expect(group.locator(`[data-project=${JSON.stringify(directory)}]`))
    .toBeVisible();
  await expect.poll(() => {
    const frame = stream.received.filter((item) => item.t === "programs")
      .at(-1) as ProgramsFrame | undefined;
    const order = stream.received.filter((item) => item.t === "projects.order")
      .at(-1) as ProjectOrderFrame | undefined;
    const saved = order?.projects.find(({ directories }) =>
      directories.includes(directory)
    );
    return saved && frame?.members[saved.id];
  }).toEqual({ program: programID, by: "user" });
});
