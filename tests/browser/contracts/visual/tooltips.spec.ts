// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, throughDuration } from "../../fixtures/wire.ts";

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

test.describe("help competes with an interactive surface", () => {
  test.use({ profile: "composer-pickers" });

  test("visual.open-picker-owns-admission-of-control-help", {
    tag: ["@visual", "@composer", "@isolated", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Open picker and control help",
    });
    await openSession(state, page, id);
    const model = page.locator(".otk-model-picker > button");
    const help = page.locator(".otk-popover-tooltip:popover-open");
    const search = page.getByRole("combobox", { name: "Search models..." });
    const attach = page.getByRole("button", {
      name: "Attach files",
      exact: true,
    });
    const duration = await page.locator("html").evaluate((html) => {
      const token = getComputedStyle(html).getPropertyValue(
        "--hover-open-delay",
      )
        .trim();
      return parseFloat(token) * (token.endsWith("ms") ? 1 : 1000);
    });
    // Absence has to survive the actual hover deadline, not just the next paint.
    const noHelpThroughHoverDelay = () =>
      throughDuration(duration, async () => expect(await help.count()).toBe(0));

    await model.hover();
    await expect(help).toHaveText(/choose which model/);
    const description = await model.getAttribute("aria-description");
    await page.keyboard.press("Control+'");
    await expect(search).toBeFocused();
    await expect(help).toHaveCount(0);
    await expect(model).toHaveAccessibleDescription(description!);

    await page.mouse.move(2, 2);
    await model.hover();
    await noHelpThroughHoverDelay();
    await expect(search).toBeVisible();

    await attach.hover();
    await noHelpThroughHoverDelay();
    await expect(search).toBeVisible();
    await search.fill("scripted");
    const option = page.getByRole("option").first();
    await option.locator(".otk-picker-option").hover();
    await noHelpThroughHoverDelay();

    await page.keyboard.press("Escape");
    await expect(search).toBeHidden();
    await noHelpThroughHoverDelay();
    await page.mouse.move(2, 2);
    await model.hover();
    await expect(help).toHaveText(/choose which model/);
  });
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
