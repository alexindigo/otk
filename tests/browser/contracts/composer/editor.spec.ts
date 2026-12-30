// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import { send } from "../../pages/primary-action.ts";
import {
  chips,
  holdUploads,
  pasteText,
  pendingChips,
  upload,
} from "../../pages/composer.ts";

test(
  "composer.editor-dialog-and-action-geometry",
  { tag: "@composer" },
  async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Editor geometry",
    });
    await openSession(state, page, session.id);
    await holdUploads(page);
    await upload(page, [{ name: "geometry.txt", bytes: btoa("geometry") }]);
    await expect(pendingChips(page)).toHaveCount(1);
    const action = page.getByRole("button", {
      name: "Edit prompt",
      exact: true,
    });
    await expect(action).toHaveAccessibleDescription(
      "Prompt editor - open a larger editor for this draft.",
    );
    await expect(action).toHaveClass(/otk-icon-button/);
    await expect(action).toHaveText("");
    await expect(action.locator("svg")).toHaveAttribute("aria-hidden", "true");
    await expect(action.locator("svg path")).toBeAttached();
    await expect.poll(() =>
      action.boundingBox().then((r) => r && [r.width, r.height])
    ).toEqual([28, 28]);
    await expect(send(page)).toBeVisible();
    await expect(send(page)).toBeDisabled();
    await page.evaluate(() =>
      (globalThis as unknown as Window).composerReads[0].complete()
    );
    await pasteText(
      page,
      Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n"),
    );
    await chips(page).filter({ hasText: "200 lines" }).locator("button").first()
      .click();
    // This chip opens the raw pasted-text editor, not the full prompt editor.
    const editor = page.getByRole("dialog", {
      name: "Edit pasted text",
      exact: true,
    }).locator("textarea[name=editor]");
    await expect(editor).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await expect.poll(() =>
      editor.evaluate((element) => {
        const d = element.closest(".otk-surface.is-dialog")!
            .getBoundingClientRect(),
          t = element.getBoundingClientRect(),
          f = element.closest(".otk-editor")!.querySelector("footer")!
            .getBoundingClientRect();
        return t.height > innerHeight * .6 && f.top >= t.bottom &&
          d.bottom - f.bottom < 24 && Math.abs(d.top - 16) <= .5 &&
          Math.abs(innerHeight - d.bottom - 16) <= .5;
      })
    ).toBe(true);
  },
);
