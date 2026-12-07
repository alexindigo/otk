// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import { cleanup, viewport } from "../../pages/terminal.ts";

test("terminal.composer-highlight-follows-owned-shell-across-reloads", {
  tag: "@terminal",
}, async ({ page, state }) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Composer terminal",
  });
  const button = page.locator(".otk-composer").getByRole("button", {
    name: /^(Open|Hide) terminal$/,
  });
  const dock = page.getByRole("region", { name: "Terminal", exact: true });
  const input = page.getByRole("textbox", { name: "Terminal input" });
  const expectTerminal = async (status: "none" | "idle" | "running") => {
    const painted = /\bis-on\b/;
    if (status === "none") {
      await expect(button).not.toHaveClass(painted);
      await expect(button).not.toHaveAccessibleDescription(
        /^Terminal open$|^Terminal: running$/,
      );
    } else {
      await expect(button).toHaveClass(painted);
      await expect(button).toHaveAccessibleDescription(
        status === "running" ? "Terminal: running" : "Terminal open",
      );
    }
  };
  const command = async (line: string) => {
    await expect(viewport(page)).toBeVisible();
    await expect(viewport(page)).not.toHaveAttribute(
      "aria-label",
      "Terminal output",
    );
    await viewport(page).click({ position: { x: 8, y: 8 } });
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  };
  const expectReload = async (status: "none" | "idle" | "running") => {
    await expectTerminal(status);
    await page.reload();
    await expect(button).toBeVisible();
    await expectTerminal(status);
  };
  try {
    await openSession(state, page, id);
    await expectReload("none");
    await button.click();
    await expect(dock).toBeVisible();
    await expectTerminal("idle");
    await button.click();
    await expect(dock).toBeHidden();
    await expectReload("idle");
    await expect(dock).toBeHidden();

    await button.click();
    await command("sleep 300");
    await expectTerminal("running");
    await button.click();
    await expect(dock).toBeHidden();
    await expectReload("running");
    await expect(dock).toBeHidden();

    await button.click();
    await expect(viewport(page)).toHaveAttribute("aria-label", /sleep 300/);
    await input.press("Control+c");
    await expectTerminal("idle");
    await command("exit");
    await expectReload("none");
  } finally {
    await cleanup(state, id);
  }
});
