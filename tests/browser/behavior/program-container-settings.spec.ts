// SPDX-License-Identifier: LGPL-3.0-only
import type { ProgramsFrame } from "@otk/protocol";
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { wire } from "../fixtures/wire.ts";

// Reuse the isolated profile's dedicated sidecar HOME rather than changing
// the stock native fixtures or depending on directories in the runner's HOME.
test.use({ profile: "messages-private-home" });

test(
  "settings.execution-program-list",
  { tag: ["@settings"] },
  async ({ isolatedState: state, page }) => {
    await state.controller.call("writeHomeFiles", {
      lease: state.lease.lease,
      files: { "Projects/.keep": "Cg==", ".config/opencode/.keep": "Cg==" },
    });
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    await state.product("programs.create", { name: "Work" });
    const stream = await wire(page);
    await page.goto(state.url);
    await page.locator(".otk-settings-entry").click();
    const programs = page.getByRole("table", { name: "Programs" });
    await expect(programs.getByRole("rowheader")).toHaveText(["Work", "Other"]);
    await expect(
      programs.getByRole("columnheader", { name: "Container", exact: true }),
    ).toHaveCount(0);
    await expect(programs.getByRole("status")).toHaveCount(0);
    const other = programs.getByRole("row").filter({ hasText: "Other" });
    await other.getByRole("button", { name: /New sessions run on: Host/ })
      .click();
    await page.getByText("Container: opencode + Claude Code (Debian)", {
      exact: true,
    }).last().click();
    await expect.poll(() =>
      stream.sent.find(({ frame }) => frame.method === "execution.set")?.frame
        .params
    ).toEqual({
      scope: { kind: "other", id: "other" },
      mode: "container",
      template: "opencode-debian",
    });
    await expect(
      other.getByRole("button", { name: /New sessions run on: Container:/ }),
    ).toBeVisible();
  },
);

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
    const picker = programs.getByRole("button", {
      name: /^New sessions run on:/,
    });
    await expect(templates).toContainText(
      "OpenCode 2.2.6, Claude Code 2.1.323",
    );
    await expect(templates).toContainText("Network: pasta");
    await expect(templates).toContainText("Mounts:");
    await expect(templates.getByRole("button")).toHaveCount(0);
    await expect(picker).toHaveAccessibleName("New sessions run on: Host");
    await picker.click();
    await page.getByText("Container: opencode + Claude Code (Debian)", {
      exact: true,
    }).last().click();
    await expect.poll(setting).toEqual({
      program: "other",
      container: true,
      template: "opencode-debian",
    });
    await expect(picker).toHaveAccessibleName(/Container: opencode/);
    await expect(programs.getByText(/Changes apply to new sessions/))
      .toBeVisible();
    await expect(programs.getByRole("status")).toHaveCount(0);
    await expect(programs.getByRole("button", { name: "Start", exact: true }))
      .toBeEnabled();
    await picker.click();
    await expect(
      page.getByText("Container: opencode + Claude Code (Debian)", {
        exact: true,
      }).last(),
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
    await expect(picker).toHaveAccessibleName(/missing-template/);
    await picker.click();
    await page.getByText("Host", { exact: true }).last().click();
    await expect(picker).toHaveAccessibleName("New sessions run on: Host");
    await expect.poll(() => setting()?.container).toBe(false);
  },
);
