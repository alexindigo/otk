// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { prompt } from "../../pages/composer.ts";

test.use({ profile: "contract-composer-resource-attachments" });
for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
  test(`composer.attachment-read-failure-retains-file-identity-${theme}`, {
    tag: ["@composer", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await state.product("prefs.set", { key: "theme", value: theme });
    // Fail only the browser's file-read boundary. The production upload, chip
    // owner and presenter remain untouched, rather than injecting styled state.
    await page.addInitScript(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = function () {
        return this.name === "unreadable-style5.txt"
          ? Promise.reject(new Error("Fixture file read refused"))
          : read.call(this);
      };
    });
    await page.goto(`${state.url}/#/local/tstv1-core`);
    await prompt(page).fill("Keep this draft after the file read fails");
    await page.locator('input[type="file"][aria-label="Attachments"]')
      .setInputFiles([
        {
          name: "unreadable-style5.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("unreadable"),
        },
        {
          name: "readable-style5.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("readable"),
        },
      ]);
    const attachments = page.locator(".otk-prompt");
    const notice = page.locator(".otk-toast").filter({
      hasText: "unreadable-style5.txt",
    });
    await expect(notice).toHaveCount(1);
    await expect(notice).toContainText("Reading attachment failed");
    await expect(
      attachments.getByRole("button", {
        name: "Remove [File 1]",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      attachments.getByRole("button", {
        name: "Remove [File 2]",
        exact: true,
      }),
    ).toBeVisible();
    await expect(attachments.locator(".otk-prompt-pill")).toHaveCount(2);
    await expect(
      attachments.locator(".otk-failure-heading, .otk-prompt-tray .has-error"),
    )
      .toHaveCount(0);
    await expectPrompt(
      prompt(page),
      /Keep this draft after the file read fails/,
    );
  });
}
