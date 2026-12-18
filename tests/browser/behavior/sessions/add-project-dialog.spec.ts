// SPDX-License-Identifier: LGPL-3.0-only
import { mkdir, writeFile } from "node:fs/promises";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test("sessions.add-project-dialog-non-overlap-and-directory-field-errors", {
  tag: ["@sessions", "@visual", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const templatesRoot = state.directory + "/template-projects";
  await mkdir(templatesRoot, { recursive: true });
  for (let i = 1; i <= 12; i++) {
    await mkdir(`${templatesRoot}/project-${String(i).padStart(2, "0")}`);
  }
  const plainFile = state.directory + "/not-a-directory.txt";
  await writeFile(plainFile, "plain file");
  await state.product("projects.templates", {
    templates: [`${templatesRoot}/{project}`],
  });

  await page.setViewportSize({ width: 1280, height: 500 });
  await page.goto(state.url);
  await page.getByRole("button", { name: "Add project", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Add project",
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".otk-template-paths button")).toHaveCount(12);
  await page.evaluate(() =>
    document.fonts.ready.then(() =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
    )
  );

  const geometry = await dialog.evaluate((root) => {
    const form = root.querySelector("form.otk-form")!.getBoundingClientRect();
    const button = root.querySelector<HTMLElement>('button[type="submit"]')!;
    const submit = button.getBoundingClientRect();
    const paths = root.querySelector(".otk-template-paths")!
      .getBoundingClientRect();
    const heading = root.querySelector(".otk-template-paths > strong")!
      .getBoundingClientRect();
    const hit = document.elementFromPoint(
      submit.left + submit.width / 2,
      submit.top + submit.height / 2,
    );
    return {
      formBottom: form.bottom,
      submitTop: submit.top,
      submitBottom: submit.bottom,
      submitHeight: submit.height,
      pathsTop: paths.top,
      headingTop: heading.top,
      submitHit: !!hit && (hit === button || button.contains(hit)),
    };
  });
  expect(geometry.submitHeight).toBeGreaterThan(0);
  expect(geometry.submitBottom).toBeLessThanOrEqual(geometry.formBottom + 0.5);
  expect(geometry.submitBottom).toBeLessThanOrEqual(geometry.pathsTop + 0.5);
  expect(geometry.submitBottom).toBeLessThanOrEqual(geometry.headingTop + 0.5);
  expect(geometry.submitHit).toBe(true);

  const input = dialog.locator("input[name=directory]");
  const submit = dialog.locator('button[type="submit"]');
  await input.fill(state.directory + "/does-not-exist");
  await submit.click();
  await expect(dialog).toBeVisible();
  await expect(input).toHaveAttribute("aria-invalid", "true");
  const toast = page.locator(".otk-toasts");
  await expect(toast).toContainText("Directory does not exist.");
  await expect(toast).not.toContainText("action.rejected");

  await input.fill(plainFile);
  await expect(input).not.toHaveAttribute("aria-invalid", "true");
  await submit.click();
  await expect(dialog).toBeVisible();
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(toast).toContainText("Path is not a directory.");
});
