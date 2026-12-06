// SPDX-License-Identifier: LGPL-3.0-only
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ProgramsFrame } from "@otk/protocol";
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
  await expect(manualLabel).toBeVisible();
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
  await expect(manualLabel).toBeVisible();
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
  await expect(manualLabel).toBeVisible();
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
