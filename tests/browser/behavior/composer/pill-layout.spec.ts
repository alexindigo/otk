// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import { pasteText, prompt, upload } from "../../pages/composer.ts";

for (
  const [theme, name] of [
    ["otk-dark", "dark"],
    ["otk-light", "linen"],
    ["otk-light-stone", "stone"],
  ] as const
) {
  for (const [width, size] of [[1280, "wide"], [600, "narrow"]] as const) {
    test(
      `composer.pill-spacing-and-flow-${name}-${size}`,
      { tag: "@composer" },
      async ({ state, page }) => {
        await page.setViewportSize({ width, height: 800 });
        const id = await state.native<{ id: string }>("/session", "POST", {
          title: "Review the sidebar flicker",
        });
        await state.product("prefs.set", { key: "theme", value: theme });
        await state.product("prefs.set", { key: "animationsOff", value: true });
        await openSession(state, page, id.id);
        const back = page.getByRole("button", {
          name: "Back to conversation",
          exact: true,
        });
        if (size === "narrow" && await back.isVisible()) await back.click();
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await page.evaluate(() => document.fonts.ready);
        const box = prompt(page);
        const pill = box.locator(".otk-prompt-pill");
        const long = Array.from(
          { length: 18 },
          (_, index) => `Console record ${index + 1}`,
        ).join("\n");
        {
          await box.fill(
            "The sidebar flickers after every reload. Here is the console from one: ",
          );
          await pasteText(page, long);
          await box.press("End");
          await page.keyboard.insertText("It started after yesterday's merge.");
          await expect(pill).toHaveCount(1);
          await expect(
            pill.getByRole("button", { name: "Pasted 18 lines", exact: true }),
          ).toBeVisible();
          const remove = pill.getByRole("button", {
            name: "Remove Pasted 18 lines",
          });
          const geometry = () =>
            pill.evaluate((node) => {
              const outer = node.getBoundingClientRect();
              const lead = node.querySelector(".otk-prompt-pill-lead")!
                .getBoundingClientRect();
              const close = node.querySelector(".otk-prompt-pill-remove")!
                .getBoundingClientRect();
              const label = node.querySelector(".otk-prompt-pill-label")!
                .getBoundingClientRect();
              const frame = node.closest(".otk-prompt-input")!;
              return {
                rects: node.getClientRects().length,
                gaps: [
                  lead.left - outer.left,
                  outer.right - close.right,
                  lead.top - outer.top,
                  outer.bottom - lead.bottom,
                  close.top - outer.top,
                  outer.bottom - close.bottom,
                ],
                inner: [label.left - lead.right, close.left - label.right],
                slot: [close.width, close.height],
                lines: frame.getBoundingClientRect().height /
                  parseFloat(getComputedStyle(frame).lineHeight),
              };
            });
          const dirs = process.env.OTK_PASTE_ONCE_SHOTS;
          const shot = async (scene: string) => {
            if (dirs) {
              await page.screenshot({
                path: `${dirs}/${size}-${name}-${scene}.png`,
                fullPage: true,
                caret: scene === "caret-long-paste" ? "initial" : "hide",
              });
            }
          };
          const initial = await geometry();
          expect(initial.rects).toBe(1);
          for (const gap of [...initial.gaps, ...initial.inner]) {
            expect(Math.abs(gap - 2)).toBeLessThanOrEqual(1);
          }
          expect(initial.slot[0]).toBeCloseTo(initial.slot[1], 0);
          expect(initial.lines).toBe(Math.round(initial.lines));
          await shot("inline");
          await remove.hover();
          expect(await geometry()).toEqual(initial);
          await shot("remove-hover");
          await box.press("Control+a");
          await box.press("Backspace");
          await box.fill("Decode this token and tell me when it expires: ");
          await pasteText(page, "x".repeat(2400));
          await expect(pill).toHaveText("Pasted 2.4k chars");
          await box.press("ArrowLeft");
          await shot("caret-long-paste");
          await box.fill("Compare these images with ");
          await pasteText(page, "README.md");
          await expect(pill).toHaveText("@README.md");
          await box.press("End");
          await page.keyboard.insertText("after the merge.");
          const bytes = await page.evaluate(() => {
            const canvas = document.createElement("canvas");
            canvas.width = 24;
            canvas.height = 24;
            const context = canvas.getContext("2d")!;
            context.fillStyle = "#56768c";
            context.fillRect(0, 0, 24, 24);
            context.fillStyle = "#cfdbe4";
            for (const y of [6, 11, 16]) context.fillRect(4, y, 16, 2);
            return canvas.toDataURL("image/png").split(",")[1];
          });
          await upload(page, [
            { name: "before.png", bytes, mime: "image/png" },
            {
              name: "after.png",
              bytes,
              mime: "image/png",
            },
          ]);
          await expect(page.locator(".otk-prompt-tray img")).toHaveCount(2);
          await shot("images-and-mention");
          await page.getByRole("button", {
            name: "Remove Image 1",
            exact: true,
          })
            .click();
          await page.getByRole("button", {
            name: "Remove Image 2",
            exact: true,
          })
            .click();
          await expect(page.locator(".otk-prompt-tray")).toHaveCount(0);
        }
      },
    );
  }
}
