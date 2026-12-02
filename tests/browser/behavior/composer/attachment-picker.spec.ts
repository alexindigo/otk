// SPDX-License-Identifier: LGPL-3.0-only
import { setTextSize } from "../../pages/text-size.ts";
import { expect, test } from "../../fixtures/evidence.ts";
import { prompt } from "../../pages/composer.ts";

for (const phase of ["initial-load", "reload", "focused", "after-editor"]) {
  test(`composer.attachment-picker-first-click-${phase}`, {
    tag: "@composer",
  }, async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Attachment picker",
    });
    await page.goto(`${state.url}/#/local/${session.id}`);
    const attach = page.getByRole("button", {
      name: "Attach files",
      exact: true,
    });
    if (phase === "reload") {
      await expect(attach).toBeVisible();
      await page.reload();
    } else if (phase === "focused") {
      await prompt(page).click();
      await expect(prompt(page)).toBeFocused();
    } else if (phase === "after-editor") {
      await page.getByRole("button", { name: "Edit prompt", exact: true })
        .click();
      const editor = page.getByRole("dialog", { name: "Edit prompt" });
      await expect(editor).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(editor).toBeHidden();
    }

    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 5000 }),
      attach.click(),
    ]);
    await chooser.setFiles({
      name: "first-click.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("first-click attachment"),
    });
    await expect(
      page.locator(
        '.otk-prompt-pill button[aria-description$="first-click.txt"]',
      ),
    )
      .toBeVisible();
  });
}

test("composer.attachment-picker-first-click-through-toolbar-refit", {
  tag: "@composer",
}, async ({ state, page }) => {
  await page.setViewportSize({ width: 690, height: 800 });
  await state.product("layout.patch", {
    leftCollapsed: false,
    rightCollapsed: true,
    leftWidth: 360,
  });
  await setTextSize(state, page, "150");
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Attachment picker in its fixed toolbar slot",
  });
  await page.goto(`${state.url}/#/local/${session.id}`);
  const attach = page.getByRole("button", {
    name: "Attach files",
    exact: true,
  });
  await expect(attach).toBeVisible();
  await expect(page.locator("html")).toHaveCSS("--otk-scale", "1.5");
  const column = page.getByRole("separator", { name: "Project column width" });
  await expect(column).toHaveAttribute("aria-valuenow", "360");
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const { x, y } = await attach.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  await page.mouse.move(x, y);
  await page.mouse.down();

  // Widen the composer from its leading edge while the pointer is down. The
  // trailing fixed slot still owns the release; the settings can refit alone.
  await state.product("layout.patch", { leftWidth: 280 });
  await expect(column).toHaveAttribute("aria-valuenow", "280");
  expect(
    await attach.evaluate(async (el, { x, y }) => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      const hit = document.elementFromPoint(x, y);
      return {
        hit: el.contains(hit),
        box: el.getBoundingClientRect().toJSON(),
        target: hit?.outerHTML.slice(0, 300),
      };
    }, { x, y }),
  ).toMatchObject({ hit: true });

  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 5000 }),
    page.mouse.up(),
  ]);
  await chooser.setFiles([]);
  await expect(page.getByRole("button", { name: "More actions", exact: true }))
    .toHaveCount(0);
  await expect(page.getByRole("button", { name: "Attach files", exact: true }))
    .toBeVisible();
});
