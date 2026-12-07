// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import { cleanup, viewport } from "../../pages/terminal.ts";

for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
  test(`terminal.composer-scenes-${theme}`, { tag: "@terminal" }, async (
    { state, page },
    info,
  ) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await state.product("prefs.set", { key: "theme", value: theme });
    await state.product("prefs.set", { key: "animationsOff", value: true });
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Release checks",
    });
    const button = page.locator(".otk-composer").getByRole("button", {
      name: /^(Open|Hide) terminal$/,
    });
    const dock = page.getByRole("region", { name: "Terminal", exact: true });
    const capture = async (pose: string) => {
      await page.mouse.move(1279, 0);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({
        path: info.outputPath(`${pose}.png`),
        animations: "disabled",
        caret: "hide",
      });
    };

    await openSession(state, page, id);
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await expect(button).toHaveAttribute("aria-expanded", "false");
    await expect(dock).toBeHidden();
    expect(await state.product("terminal.list", { sessionID: id })).toEqual([]);
    await capture("no-terminal");

    try {
      const command = async (value: string) => {
        await expect(viewport(page)).not.toHaveAttribute(
          "aria-label",
          "Terminal output",
        );
        await viewport(page).click({ position: { x: 8, y: 8 } });
        await page.keyboard.type(value);
        await page.keyboard.press("Enter");
      };
      await button.click();
      await expect(viewport(page)).toBeVisible();
      await command(
        "unset PROMPT_COMMAND; PS1='review$ '; printf '\\033[3J\\033[2J\\033[HRelease checks ready\\n'",
      );
      await expect(viewport(page)).toHaveAttribute("aria-label", /review\$/);
      await button.click();
      await expect(dock).toBeHidden();
      await capture("idle-collapsed");

      await button.click();
      await expect(viewport(page)).toBeVisible();
      await command("sleep 300");
      await expect(
        page.getByRole("img", {
          name: "Running in terminal (1)",
          exact: true,
        }).first(),
      ).toBeVisible();
      await button.click();
      await expect(dock).toBeHidden();
      await capture("running-collapsed");

      await button.click();
      await expect(dock).toBeVisible();
      await expect(viewport(page)).toHaveAttribute("aria-label", /sleep 300/);
      await capture("running-open");
    } finally {
      await cleanup(state, id);
    }
  });
}
