// SPDX-License-Identifier: LGPL-3.0-only
import { mkdir, stat, writeFile } from "node:fs/promises";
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
  await expect(dialog.getByRole("textbox", { name: "Project name" }))
    .toBeVisible();
  await dialog.getByRole("button", { name: "Advanced", exact: true }).click();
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
  const missing = state.directory + "/does-not-exist/nested";
  const create = dialog.getByRole("checkbox", {
    name: "Create directory if needed",
  });
  await expect(create).not.toBeChecked();
  await input.fill(missing);
  await submit.click();
  await expect(dialog).toBeVisible();
  await expect(input).toHaveAttribute("aria-invalid", "true");
  const toast = page.locator(".otk-toasts");
  await expect(toast).toContainText("Directory does not exist.");
  await expect(toast).not.toContainText("action.rejected");
  await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" });

  await input.fill(plainFile);
  await expect(input).not.toHaveAttribute("aria-invalid", "true");
  await submit.click();
  await expect(dialog).toBeVisible();
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(toast).toContainText("Path is not a directory.");

  await input.fill(missing);
  await create.check();
  await submit.click();
  await expect(dialog).toHaveCount(0);
  expect((await stat(missing)).isDirectory()).toBe(true);
  await expect(page.locator(`[data-project=${JSON.stringify(missing)}]`))
    .toBeVisible();
});

test("sessions.add-project-name-creates-folder-from-template", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const parent = state.directory + "/projects";
  const directory = parent + "/release-tools";
  await state.product("projects.templates", {
    templates: [`${parent}/{project}`],
  });

  await page.goto(state.url);
  await page.getByRole("button", { name: "Add project", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add project", exact: true });
  const advanced = dialog.getByRole("button", {
    name: "Advanced",
    exact: true,
  });
  await expect(advanced).toHaveAttribute("aria-expanded", "false");
  await dialog.getByRole("textbox", { name: "Project name" }).fill(
    "release-tools",
  );
  await expect(dialog.getByText(directory, { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Add project", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  expect((await stat(directory)).isDirectory()).toBe(true);
  await expect(page.locator(`[data-project=${JSON.stringify(directory)}]`))
    .toBeVisible();
});

test(
  "sessions.add-project-leading-underscore-into-program-persists-across-reload",
  {
    tag: ["@sessions", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    const parent = state.directory + "/projects";
    const directory = parent + "/_distribution";
    await state.product("projects.templates", {
      templates: [`${parent}/{project}`],
    });
    await state.product("layout.patch", { leftCollapsed: false });
    const existing = await state.product("projects.add", {
      name: "seed-project",
      create: true,
    });
    const created = await state.product("programs.create", {
      name: "thrudhame",
      projects: [existing.otkProjectID!],
    });

    await page.goto(state.url);
    const programHeading = page.locator(
      `[data-program=${JSON.stringify(created.id)}]`,
    );
    await expect(programHeading).toBeVisible();
    const programGroup = programHeading.locator(
      "xpath=ancestor::section[contains(@class, 'otk-program-group')][1]",
    );
    await programHeading.getByRole("button", {
      name: "Add project to thrudhame",
      exact: true,
    }).click();
    const dialog = page.getByRole("dialog", {
      name: "Add project to thrudhame",
      exact: true,
    });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("textbox", { name: "Project name" }).fill(
      "_distribution",
    );
    await expect(dialog.getByText(directory, { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Add project", exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
    expect((await stat(directory)).isDirectory()).toBe(true);

    const rowInProgram = programGroup.locator(
      `.otk-project-row[data-project=${JSON.stringify(directory)}]`,
    );
    await expect(rowInProgram).toBeVisible();
    await expect(rowInProgram).toHaveAttribute("data-group", "active");
    await expect(
      page.locator(
        `[data-program="other"]`,
      ).locator(
        "xpath=ancestor::section[contains(@class, 'otk-program-group')][1]",
      ).locator(`.otk-project-row[data-project=${JSON.stringify(directory)}]`),
    ).toHaveCount(0);
    await expect(
      page.locator(
        `.otk-project-row[data-group="discovered"][data-project=${
          JSON.stringify(directory)
        }]`,
      ),
    ).toHaveCount(0);

    await page.reload();
    const reloadedGroup = page.locator(
      `[data-program=${JSON.stringify(created.id)}]`,
    ).locator(
      "xpath=ancestor::section[contains(@class, 'otk-program-group')][1]",
    );
    await expect(
      reloadedGroup.locator(
        `.otk-project-row[data-project=${JSON.stringify(directory)}]`,
      ),
    ).toBeVisible();
  },
);
