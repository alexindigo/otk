// SPDX-License-Identifier: LGPL-3.0-only
import type { ProgramsFrame } from "@otk/protocol";
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { wire } from "../fixtures/wire.ts";

// Reuse the isolated profile's dedicated sidecar HOME rather than changing
// the stock native fixtures or depending on directories in the runner's HOME.
test.use({ profile: "messages-private-home" });

test(
  "sessions.settings-other-container",
  { tag: ["@sessions"] },
  async ({ isolatedState: state, page }, info) => {
    await state.controller.call("writeHomeFiles", {
      lease: state.lease.lease,
      files: { "Projects/.keep": "Cg==", ".config/opencode/.keep": "Cg==" },
    });
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    const stream = await wire(page);
    const setting = () =>
      (stream.received.filter((frame) => frame.t === "programs").at(-1) as
        | ProgramsFrame
        | undefined)?.containerSettings?.setting;
    await page.goto(state.url);
    await page.locator(".otk-settings-entry").click();
    const programs = page.getByRole("region", {
      name: "Programs",
      exact: true,
    });
    const templates = page.getByRole("region", {
      name: "Templates",
      exact: true,
    });
    const toggle = programs.getByRole("switch", { name: "Run in a container" });
    await expect(templates).toContainText(
      "OpenCode 2.2.6, Claude Code 2.1.323",
    );
    await expect(templates).toContainText("Network: pasta");
    await expect(templates).toContainText("Mounts:");
    await expect(templates.getByRole("button")).toHaveCount(0);
    await expect(toggle).not.toBeChecked();
    await expect(programs.getByRole("button", { name: /^Container template:/ }))
      .toHaveCount(0);
    await toggle.click();
    await expect.poll(setting).toEqual({
      program: "other",
      container: true,
      template: "opencode-debian",
    });
    await expect(toggle).toBeChecked();
    await expect(programs.getByText("Applies to new sessions"))
      .toBeVisible();
    await expect(programs.getByRole("status")).toHaveText(
      "Container: Not started",
    );
    await expect(programs.getByRole("button", { name: "Start", exact: true }))
      .toBeEnabled();
    const picker = programs.getByRole("button", {
      name: /^Container template:/,
    });
    await picker.click();
    await expect(
      page.getByText("opencode + Claude Code (Debian)", { exact: true }).last(),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    if (process.env.OTK_CAPTURE_CONTAINER_SETTINGS === "1") {
      for (
        const [theme, id] of [["dark", "otk-dark"], ["linen", "otk-light"]]
      ) {
        await state.product("prefs.set", { key: "theme", value: id });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          id,
        );
        await page.evaluate(() => document.fonts.ready);
        await programs.evaluate((node) =>
          node.scrollIntoView({ block: "start" })
        );
        await page.screenshot({
          path: info.outputPath(`container-settings-${theme}.png`),
        });
      }
    }

    await state.product("programs.container", {
      program: "other",
      container: true,
      template: "missing-template",
    });
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    await page.reload();
    if (!(await programs.isVisible())) {
      await page.locator(
        ".otk-settings-entry",
      ).click();
    }
    await expect(programs.getByRole("alert")).toHaveText(
      'Container template "missing-template" not found',
    );
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(programs.getByRole("alert")).toHaveCount(0);
  },
);
