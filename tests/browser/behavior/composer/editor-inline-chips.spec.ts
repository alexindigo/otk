// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import {
  completeUpload,
  holdUploads,
  prompt,
  upload,
} from "../../pages/composer.ts";
import { expectPrompt } from "../../support/prompt.ts";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=";

test(
  "composer.fullscreen-preview-resumes-staged-chips-and-cancel-rolls-back-removal",
  {
    tag: "@composer",
  },
  async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {});
    await openSession(state, page, session.id);
    await prompt(page).fill("Original ");
    await upload(page, [{ name: "photo.png", mime: "image/png", bytes: png }]);
    await expect(prompt(page).locator(".otk-prompt-pill[aria-busy=false]"))
      .toHaveCount(1);
    await page.getByRole("button", { name: "Edit prompt", exact: true })
      .click();
    const editor = page.locator("#otk-editor-input");
    await expect(editor).toBeFocused();
    await editor.press("Control+Home");
    await editor.pressSequentially("Edited ");
    const image = editor.locator(".otk-prompt-pill");
    await expect(image.locator("img")).toHaveCount(0);
    await expect(image.locator("svg")).toHaveCount(2);
    await image.getByRole("button", { name: "@photo.png", exact: true })
      .click();
    await expect(page.getByRole("dialog", { name: "photo.png", exact: true }))
      .toBeVisible();
    await page.keyboard.press("Escape");
    await expectPrompt(editor, "Edited Original @photo.png ");
    await expect(editor).toBeFocused();
    await image.getByRole("button", { name: "@photo.png", exact: true })
      .click();
    await page.getByRole("button", { name: "Remove from prompt", exact: true })
      .click();
    await expectPrompt(editor, "Edited Original  ");
    await expect(editor.locator(".otk-prompt-pill")).toHaveCount(0);
    await page.locator(".otk-editor footer").getByRole("button", {
      name: "Cancel",
      exact: true,
    }).click();
    await page.getByRole("group", { name: "Discard changes?", exact: true })
      .getByRole("button", { name: "Discard", exact: true }).click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expectPrompt(prompt(page), "Original @photo.png ");
    await expect(
      prompt(page).getByRole("button", { name: "@photo.png", exact: true }),
    ).toBeVisible();
  },
);

test(
  "composer.fullscreen-paste-and-drop-save-before-upload-retains-original-image-bytes",
  {
    tag: "@composer",
  },
  async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {});
    await openSession(state, page, session.id);
    await prompt(page).fill("Keep ");
    await page.getByRole("button", { name: "Edit prompt", exact: true })
      .click();
    const editor = page.locator("#otk-editor-input");
    await editor.press("Control+End");
    await holdUploads(page);
    await editor.evaluate((element, bytes) => {
      const data = new DataTransfer();
      data.items.add(
        new File(
          [Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))],
          "image.png",
          { type: "image/png" },
        ),
      );
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }),
      );
    }, png);
    await expect(
      editor.getByRole("button", {
        name: "@pasted-image-1.png reading...",
        exact: true,
      }),
    ).toBeVisible();
    await page.locator(".otk-editor footer").getByRole("button", {
      name: "Save",
      exact: true,
    }).click();
    await completeUpload(page, 0);
    await expect(prompt(page).locator(".otk-prompt-pill[aria-busy=false]"))
      .toHaveCount(1);
    await page.getByRole("button", { name: "Edit prompt", exact: true })
      .click();
    await editor.press("Control+End");
    await editor.evaluate((element, bytes) => {
      const data = new DataTransfer();
      data.items.add(
        new File(
          [Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))],
          "image.png",
          { type: "image/png" },
        ),
      );
      element.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
        }),
      );
    }, png);
    await expect(editor.locator(".otk-prompt-pill")).toHaveCount(2);
    await page.locator(".otk-editor footer").getByRole("button", {
      name: "Save",
      exact: true,
    }).click();
    await completeUpload(page, 1);
    await expect(prompt(page).locator(".otk-prompt-pill[aria-busy=false]"))
      .toHaveCount(2);
    await expectPrompt(
      prompt(page),
      "Keep @pasted-image-1.png @pasted-image-2.png ",
    );
    for (const name of ["pasted-image-1.png", "pasted-image-2.png"]) {
      await prompt(page).getByRole("button", { name: `@${name}`, exact: true })
        .click();
      const preview = page.getByRole("dialog", { name, exact: true });
      await expect(preview.locator(".otk-image-view img")).toHaveAttribute(
        "src",
        `data:image/png;base64,${png}`,
      );
      await page.keyboard.press("Escape");
    }
  },
);
