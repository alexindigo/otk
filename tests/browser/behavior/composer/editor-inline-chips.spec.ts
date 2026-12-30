// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import type { Locator } from "@playwright/test";
import { openSession } from "../../fixtures/wire.ts";
import {
  completeUpload,
  holdUploads,
  prompt,
  upload,
} from "../../pages/composer.ts";
import { editorBox, expectEditor, expectPrompt } from "../../support/prompt.ts";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=";

async function pasteEditorImage(editor: Locator) {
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
}

for (const save of [false, true]) {
  test(
    `composer.fullscreen-upload-owner-survives-navigation-${
      save ? "saved" : "staged"
    }`,
    {
      tag: "@composer",
    },
    async ({ state, page }) => {
      const origin = await state.native<{ id: string }>("/session", "POST", {});
      const other = await state.native<{ id: string }>("/session", "POST", {});
      await openSession(state, page, other.id);
      await openSession(state, page, origin.id);
      await page.getByRole("button", { name: "Edit prompt", exact: true })
        .click();
      const editor = editorBox(page);
      await holdUploads(page);
      await pasteEditorImage(editor);
      await expect(editor.locator(".otk-prompt-pill")).toHaveAttribute(
        "aria-busy",
        "true",
      );
      if (save) {
        await page.locator(".otk-editor footer").getByRole("button", {
          name: "Save",
          exact: true,
        }).click();
      }
      await page.goto(`${state.url}/#/local/${other.id}`);
      await expect(page).toHaveURL(new RegExp(`${other.id}$`));
      await prompt(page).fill("Keep the other draft");
      await completeUpload(page, 0);
      await expectPrompt(prompt(page), "Keep the other draft");
      await expect(prompt(page).locator(".otk-prompt-pill")).toHaveCount(0);
      await openSession(state, page, origin.id);
      const surface = save ? prompt(page) : editor;
      await expect(surface.locator(".otk-prompt-pill")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      await expectPrompt(surface, "@pasted-image-1.png ");
      await surface.getByRole("button", {
        name: "@pasted-image-1.png",
        exact: true,
      }).click();
      await expect(
        page.getByRole("dialog", { name: "pasted-image-1.png", exact: true })
          .locator(".otk-image-view img"),
      ).toHaveAttribute("src", `data:image/png;base64,${png}`);
      await page.keyboard.press("Escape");
      if (!save) {
        await page.locator(".otk-editor footer").getByRole("button", {
          name: "Save",
          exact: true,
        }).click();
      }
    },
  );
}

test(
  "composer.fullscreen-removed-pending-upload-undo-and-reload-retain-bytes",
  {
    tag: "@composer",
  },
  async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {});
    await openSession(state, page, session.id);
    await page.getByRole("button", { name: "Edit prompt", exact: true })
      .click();
    const editor = editorBox(page);
    await holdUploads(page);
    await pasteEditorImage(editor);
    const pill = editor.locator(".otk-prompt-pill");
    await expect(pill).toHaveAttribute("aria-busy", "true");
    await pill.getByRole("button", { name: /^Remove/ }).click();
    await expect(pill).toHaveCount(0);
    await completeUpload(page, 0);
    await editor.press("Control+z");
    await expect(pill).toHaveAttribute("aria-busy", "false");
    await page.reload();
    await expectEditor(page, "@pasted-image-1.png ");
    await expect(pill).toHaveAttribute("aria-busy", "false");
    await pill.getByRole("button", { name: "@pasted-image-1.png", exact: true })
      .click();
    await expect(
      page.getByRole("dialog", { name: "pasted-image-1.png", exact: true })
        .locator(".otk-image-view img"),
    ).toHaveAttribute("src", `data:image/png;base64,${png}`);
    await page.keyboard.press("Escape");
    await expectEditor(page, "@pasted-image-1.png ");
    await page.locator(".otk-editor footer").getByRole("button", {
      name: "Save",
      exact: true,
    }).click();
    await expectPrompt(prompt(page), "@pasted-image-1.png ");
  },
);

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
    const editor = editorBox(page);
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
    const editor = editorBox(page);
    await editor.press("Control+End");
    await holdUploads(page);
    await pasteEditorImage(editor);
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
