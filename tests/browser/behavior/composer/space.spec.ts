// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import { pasteText, prompt, reply, upload } from "../../pages/composer.ts";
import { expectPrompt } from "../../support/prompt.ts";

const overflow = Array.from({ length: 24 }, (_, index) => `line ${index}`)
  .join("\n");

test("composer.focused-editor-owns-space-before-viewport-scrolling", {
  tag: "@composer",
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Settled reply",
  });
  await openSession(state, page, session.id);
  const box = prompt(page);
  await state.queue(["Finished."]);
  await box.fill("Start");
  await box.press("Enter");
  await reply(state, page, session.id, "Finished.");

  for (const mode of ["Prompt", "Shell"]) {
    if (mode === "Shell") {
      await box.fill("");
      await box.press("!");
      await expect(box).toHaveAccessibleName("Shell");
    }
    for (
      const [label, text] of [["empty", ""], ["short", "word"], [
        "overflowing",
        overflow,
      ]]
    ) {
      await test.step(`${mode}: ${label}`, async () => {
        await box.fill(text);
        await expectPrompt(box, text);
        await expect(box).toBeFocused();
        await expect.poll(() =>
          box.evaluate((el) => el.scrollHeight > el.clientHeight)
        ).toBe(label === "overflowing");
        await page.keyboard.press("Space");
        await expectPrompt(box, text + " ");
      });
    }
  }
});

test("composer.space-at-atom-boundaries-and-in-a-selected-range", {
  tag: "@composer",
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {});
  await openSession(state, page, session.id);
  const box = prompt(page);
  await box.fill(overflow + "\n");
  await pasteText(page, "README.md");
  const reference = box.getByRole("button", {
    name: "@README.md",
    exact: true,
  });
  await expect(reference).toBeVisible();
  await expectPrompt(box, `${overflow}\n@README.md `);
  await expect(box).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Space");
  await expectPrompt(box, `${overflow}\n@README.md  `);
  await expect(reference).toBeVisible();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+Space");
  await expectPrompt(box, `${overflow}\n @README.md  `);
  await expect(reference).toBeVisible();
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+Home");
  await page.keyboard.press("Space");
  await expectPrompt(box, `${overflow}\n `);
  await expect(reference).toHaveCount(0);
});

test(
  "composer.running-reply-with-attachment-and-active-mention-leaves-space-to-draft",
  {
    tag: "@composer",
  },
  async ({ state, page }) => {
    const { id } = await state.native<{ id: string }>("/session", "POST", {});
    await openSession(state, page, id);
    const box = prompt(page);
    const held = await state.queue(["Finished."], "held");
    try {
      await box.fill("Start");
      await box.press("Enter");
      await expect(page.getByRole("button", { name: "Stop", exact: true }))
        .toBeVisible();
      await box.fill(`${overflow}\n@README`);
      await upload(page, [{
        name: "pixel.png",
        mime: "image/png",
        bytes:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=",
      }]);
      const attachment = page.locator(".otk-prompt-tray img");
      await expect(attachment).toBeVisible();
      await expect(page.locator(".otk-autocomplete")).toContainText(
        "README.md",
      );
      await expect(box).toBeFocused();
      await page.keyboard.press("Space");
      await expectPrompt(box, `${overflow}\n@README `);
      await expect(attachment).toBeVisible();
    } finally {
      await state.release(held.gate);
    }
    await reply(state, page, id, "Finished.");
  },
);
