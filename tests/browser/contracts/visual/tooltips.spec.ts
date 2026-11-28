// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";

test.use({ profile: "contract-visual-inbox" });

async function assertHelp(page: Page, surface: string) {
  const findings = await page.evaluate(() => {
    const selector = [
      "button",
      "a[href]",
      "summary",
      "input[type=checkbox]",
      "input[type=radio]",
      "input[type=range]",
      "input[type=submit]",
      "input[type=button]",
      "input[type=reset]",
      '[role="button"]',
      '[role="tab"]',
      '[role="option"]',
      '[role="menuitem"]',
      '[role="switch"]',
      '[role="scrollbar"]',
      '[role="separator"][tabindex]',
    ].join(",");
    const modal = document.querySelector("dialog:modal");
    return Array.from(document.querySelectorAll<HTMLElement>(selector)).flatMap(
      (el) => {
        if (
          !el.checkVisibility({ checkVisibilityCSS: true }) ||
          el.closest('[inert], [aria-hidden="true"]') ||
          (modal && !modal.contains(el))
        ) return [];
        const name = el.getAttribute("aria-label") ?? el.innerText.trim();
        const description = el.getAttribute("aria-description")?.trim();
        return el.dataset.otkTooltip && description && description !== name &&
            !el.hasAttribute("title")
          ? []
          : [{
            name,
            tag: el.tagName,
            class: el.className,
            description,
            title: el.title,
          }];
      },
    );
  });
  expect(findings, surface).toEqual([]);
}

test("visual.tooltips-cover-visible-actions", {
  tag: ["@visual", "@isolated", "@contracts"],
}, async ({ isolatedState: state, page }, info) => {
  await page.goto(state.url);
  const search = page.getByRole("button", {
    name: "Search commands",
    includeHidden: true,
  });
  await expect(search).toBeVisible();
  const popup = page.locator(".otk-popover-tooltip:popover-open");
  const palette = page.getByRole("dialog", { name: "Commands" });
  const searchHelp =
    "Command search - open the searchable list of actions and navigation.";
  const assertPaletteShortcut = async (key: string) => {
    await expect(palette).toBeVisible();
    const row = palette.locator('[data-command="palette.open"]');
    const kbd = row.locator("kbd");
    await expect(kbd).toBeVisible();
    await expect(kbd).toHaveText(key);
    const description = `${searchHelp} (${await kbd.innerText()})`;
    await expect(search).toHaveAttribute("aria-description", description);
    await expect(row).toHaveAccessibleDescription(description);
  };
  await expect(search).toHaveAccessibleDescription(`${searchHelp} (Ctrl+K)`);
  await search.hover();
  await expect(popup).toHaveText(
    await search.getAttribute("aria-description") ?? "",
  );
  const [tip, button] = await Promise.all([
    popup.boundingBox(),
    search.boundingBox(),
  ]);
  expect(
    tip!.y + tip!.height <= button!.y + 1 ||
      tip!.y >= button!.y + button!.height - 1,
  ).toBe(true);
  await page.screenshot({ path: info.outputPath("tooltip-dark.png") });
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);
  await page.mouse.move(2, 2);
  await page.keyboard.press("Tab");
  await search.focus();
  await expect(popup).toHaveText(/Command search - open the searchable list/);
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);
  await expect(search).toBeFocused();
  await assertHelp(page, "welcome");
  await page.keyboard.press("Control+k");
  await assertPaletteShortcut("Ctrl+K");
  await assertHelp(page, "command palette");
  await page.keyboard.press("Escape");
  await state.product("prefs.set", { key: "theme", value: "otk-light" });
  await page.mouse.move(2, 2);
  await search.hover();
  await expect(popup).toBeVisible();
  await page.screenshot({ path: info.outputPath("tooltip-linen.png") });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("button", { name: "Close settings" }))
    .toBeVisible();
  await assertHelp(page, "settings");
  await openSession(state, page, "tstv1-otk");
  await expect(page.locator(".otk-prompt-send-slot button")).toBeVisible();
  await assertHelp(page, "session and composer");
  await page.locator('[data-panel-view="sessions"]').click();
  await expect(page.locator(".otk-session-row").first()).toBeVisible();
  await assertHelp(page, "session tree");
  await page.getByRole("button", { name: "Edit prompt", exact: true }).click();
  await expect(page.locator('textarea[name="editor"]')).toBeVisible();
  await assertHelp(page, "prompt editor");
  await page.keyboard.press("Escape");
  await state.product("prefs.set", {
    key: "keymap",
    value: { "palette.open": "Ctrl+j" },
  });
  await expect(search).toHaveAccessibleDescription(`${searchHelp} (Ctrl+J)`);
  await page.keyboard.press("Control+j");
  await assertPaletteShortcut("Ctrl+J");
  await assertHelp(page, "remapped palette");
});

test.describe("typed request controls", () => {
  test.use({ profile: "contract-typed-forms" });
  test("visual.tooltips-cover-request-controls", {
    tag: ["@visual", "@attention", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await openSession(state, page, "tstv1-forms");
    const form = page.locator('[data-form="typed-session"]');
    await expect(form).toBeVisible();
    await assertHelp(page, "typed form");
    await form.getByRole("button", { name: "Override value" }).click();
    await assertHelp(page, "typed form with an override");
    const external = form.getByRole("link", { name: "Open external step" });
    await expect(external).toHaveAccessibleDescription(/open.*new tab/i);
  });
});
