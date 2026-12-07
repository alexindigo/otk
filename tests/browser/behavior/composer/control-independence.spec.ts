// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";

test.use({ profile: "composer-pickers" });

for (const width of [600, 800, 1280]) {
  test(`composer.controls-independent-of-model-label-at-${width}`, {
    tag: ["@composer", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await page.setViewportSize({ width, height: 800 });
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Footer control independence",
    });
    await openSession(state, page, id, {
      leftCollapsed: true,
      rightCollapsed: true,
    });
    const row = page.locator(".otk-prompt-actions");
    const model = row.getByRole("button", { name: /^Model:/ });
    const attach = row.getByRole("button", {
      name: "Attach files",
      exact: true,
    });
    const terminal = row.getByRole("button", {
      name: "Open terminal",
      exact: true,
    });
    await expect(model).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const boxes =
      async () => [await attach.boundingBox(), await terminal.boundingBox()];
    let first: Awaited<ReturnType<typeof boxes>> | undefined;
    const long =
      "Panoramic reasoning model with a deliberately long catalog label for the independent composer toolbar";
    for (const name of ["Plain model", long, "Plain model"]) {
      await model.click();
      await page.getByRole("listbox", { name: "Choose model" })
        .getByRole("button", { name: new RegExp(`^${name}(?: Free)?$`) })
        .click();
      await expect(model).toHaveAccessibleName(new RegExp(name));
      await expect(model).toHaveAttribute("aria-description", new RegExp(name));
      await expect(attach).toBeVisible();
      await expect(terminal).toBeVisible();
      await expect(
        row.getByRole("button", { name: "More actions", exact: true }),
      ).toHaveCount(0);
      const current = await boxes();
      expect(
        current.every((box) => box && box.x >= 0 && box.x + box.width <= width),
      ).toBe(true);
      if (name === long) {
        await expect.poll(() =>
          model.locator(".otk-composer-model-name").evaluate(
            (label) => label.scrollWidth > label.clientWidth,
          )
        ).toBe(true);
      }
      if (first) expect(current).toEqual(first);
      else first = current;
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 5000 }),
        attach.click(),
      ]);
      await chooser.setFiles([]);
    }
  });
}
