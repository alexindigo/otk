// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { seed } from "../../pages/attention.ts";
import { pick, rightClick } from "../../pages/menus.ts";
import { promptBox } from "../../support/prompt.ts";

test.use({ profile: "sessions-tasks" });

test("sessions.new-project-starts-with-task-not-taskless-session", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await seed(state, "Existing project session");
  const parent = state.directory + "/projects";
  const directory = parent + "/distribution";
  await state.product("projects.templates", {
    templates: [`${parent}/{project}`],
  });

  await page.goto(state.url);
  await page.getByRole("button", { name: "Add project", exact: true }).click();
  const addDialog = page.getByRole("dialog", {
    name: "Add project",
    exact: true,
  });
  await addDialog.getByRole("textbox", { name: "Project name" }).fill(
    "distribution",
  );
  await addDialog.getByRole("button", { name: "Add project", exact: true })
    .click();
  await expect(addDialog).toHaveCount(0);

  // Step 1: Brand-new project lands on task-first ProjectLanding with zero taskless sessions.
  const hero = page.locator('.otk-pane-hero[data-signal="rest"]');
  const newTaskButton = hero.getByRole("button", {
    name: "New task",
    exact: true,
  });
  const expectTaskFirstLanding = async () => {
    await expect(page).toHaveURL(/#project\//);
    await expect(page).not.toHaveURL(/\/new\//);
    await expect(
      page.getByRole("tablist", { name: "Tasks" }).getByRole("tab"),
    ).toHaveCount(0);
    await expect(page.locator(".otk-breadcrumb-row")).toHaveCount(0);
    await expect(page.locator(".otk-session-view")).toHaveCount(0);
    await expect(hero.getByRole("status")).toHaveText(
      "No tasks yet. Create a task to start a session.",
    );
    await expect(newTaskButton).toBeVisible();
  };

  const nativeSessionsInDirectory = async () =>
    (await state.native<{ id: string; directory?: string }[]>("/session"))
      .filter((e) => e.directory === directory);

  await expectTaskFirstLanding();
  expect(await state.product("tasks.list", { directory })).toEqual([]);
  expect(await nativeSessionsInDirectory()).toHaveLength(0);

  // Step 2: Switch away to another project and back; still task-first with no volunteered draft.
  await page.locator(
    `[data-project=${JSON.stringify(state.directory)}] .otk-project-open`,
  ).click();
  await page.locator(
    `[data-project=${JSON.stringify(directory)}] .otk-project-open`,
  ).click();
  await expectTaskFirstLanding();

  // Step 3: Project Session Map offers New task (not New session) and opens the New task dialog.
  await page.getByRole("button", { name: "Session map", exact: true }).click();
  const mapNew = page.locator(".otk-map-new");
  await expect(mapNew).toHaveText("New task");
  await expect(
    page.getByRole("button", { name: "New session", exact: true }),
  ).toHaveCount(0);
  await mapNew.click();
  const taskDialog = page.getByRole("dialog", {
    name: "New task",
    exact: true,
  });
  await expect(taskDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);

  // Step 4: Return to landing, create a task, and verify draft task tab + composer without taskless +.
  await page.locator(
    `[data-project=${JSON.stringify(directory)}] .otk-project-open`,
  ).click();
  await expectTaskFirstLanding();
  await newTaskButton.click();
  await expect(taskDialog).toBeVisible();
  await taskDialog.locator("input[name=taskName]").fill("Initial setup");
  await taskDialog.getByRole("button", { name: "Save task", exact: true })
    .click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);

  const draftTab = page.getByRole("tab", { name: "Initial setup" });
  await expect(draftTab).toBeVisible();
  await expect(draftTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".otk-composer-target .otk-composer-task"))
    .toHaveText("Initial setup");
  await expect(page.locator(".otk-composer-target .otk-composer-destination"))
    .toHaveText("New session");
  await expect(page.getByRole("button", { name: "Discard", exact: true }))
    .toBeVisible();
  await expect(
    page.locator(".otk-breadcrumb-row").getByRole("button", {
      name: "New session in this project",
    }),
  ).toHaveCount(0);
  await expect(page.locator(".otk-breadcrumb-row .otk-new-session"))
    .toHaveCount(0);
  expect(await state.product("tasks.list", { directory })).toEqual([]);
  expect(await nativeSessionsInDirectory()).toHaveLength(0);

  // Step 5: Send first prompt -> materializes task and first session inside it, and enables task +.
  await state.queue(["Initial setup reply"]);
  await promptBox(page).fill("Hello from initial setup");
  await promptBox(page).press("Enter");
  await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
  await expect(page.getByText("Initial setup reply", { exact: true }))
    .toBeVisible({ timeout: 60_000 });
  const [task] = await state.product("tasks.list", { directory });
  expect(task?.name).toBe("Initial setup");
  expect(task?.sessions).toHaveLength(1);
  await expect(page).toHaveURL(new RegExp(`${task.sessions[0]}$`));
  await expect(
    page.locator(".otk-breadcrumb-row").getByRole("button", {
      name: "New session in this task",
    }),
  ).toBeVisible();

  // Step 6: Close the only task -> returns to task-first landing with no volunteered taskless session.
  const liveTab = page.locator(`[data-tab=${JSON.stringify(task.id)}]`);
  await expect(liveTab).toHaveAttribute("aria-selected", "true");
  await rightClick(page, liveTab);
  await pick(page, "Close task");
  await expectTaskFirstLanding();
});
