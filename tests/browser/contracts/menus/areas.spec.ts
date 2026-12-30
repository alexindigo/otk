// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import {
  appActions,
  clipboard,
  composerInputActions,
  contextMenu,
  copied,
  dismiss,
  groups,
  menuLabels,
  pick,
  rightClick,
  sessionActions,
} from "../../pages/menus.ts";
test.use({ profile: "contract-menus-inbox" });

test("menus.current-session-omits-noops-background-open-and-task-promotion", {
  tag: ["@menus", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "hold",
    sessionID: "tstv1-second",
  });
  await openSession(state, page, "tstv1-otk");
  for (
    const selector of [
      ".otk-messages",
      '[data-crumb="tstv1-otk"]',
      '[data-session="tstv1-otk"]',
    ]
  ) {
    await rightClick(page, selector, selector === ".otk-messages");
    expect(await menuLabels(page)).not.toContain("Open");
    expect(await menuLabels(page)).toContain("Add to task...");
    await dismiss(page);
  }
  for (
    const selector of [
      '[data-session="tstv1-second"]',
    ]
  ) {
    await rightClick(page, selector);
    expect(await menuLabels(page)).toContain("Open");
    await dismiss(page);
  }
  await rightClick(page, ".otk-user-bubble");
  expect(await groups(page)).toEqual([["Copy prompt"]]);
  await dismiss(page);
  await rightClick(page, ".otk-messages", true);
  await pick(page, "Add to task...");
  await page.getByRole("button", { name: "New task...", exact: true }).click();
  await page.locator(".otk-tab input").press("Escape");
  await expect(page.locator(".otk-tab[data-kind=task]")).toHaveCount(1);
  const tasks = await state.product("tasks.list", {
    directory: state.directory,
  });
  expect(tasks).toHaveLength(1);
  expect(tasks[0].sessions).toContain("tstv1-otk");
  for (
    const selector of [
      ".otk-user-bubble",
      ".otk-messages",
      '[data-crumb="tstv1-otk"]',
      '[data-session="tstv1-otk"]',
    ]
  ) {
    await rightClick(page, selector, selector === ".otk-messages");
    expect(
      (await menuLabels(page)).filter((label) =>
        ["Open", "Add to task..."].includes(label)
      ),
    ).toEqual([]);
    await dismiss(page);
  }
  await rightClick(page, '[data-session="tstv1-second"]');
  await pick(page, "Open");
  await expect(page).toHaveURL(/\/tstv1-second$/);
  await expect(page.locator('[data-message="second-message"]')).toBeVisible();
  await rightClick(page, '[data-session="tstv1-otk"]');
  expect(await menuLabels(page)).toContain("Open");
  expect(await menuLabels(page)).toContain("Move to task...");
  expect(await menuLabels(page)).not.toContain("Add to task...");
  await pick(page, "Open");
  await expect(page).toHaveURL(/\/tstv1-otk$/);
  await expect(page.locator(`[data-tab="${tasks[0].id}"]`)).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(await state.product("tasks.list", { directory: state.directory }))
    .toHaveLength(1);
});

test(
  "menus.area-groups-commands-search-focus-clipboard-editor-and-file-picker",
  { tag: ["@menus", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    const entries =
      (await state.observe<{ entries: { id: string; directory: string }[] }>())
        .entries;
    for (const entry of [entries[0], entries[3]]) {
      await state.product("projects.visit", {
        directory: entry.directory,
        active: true,
      });
    }
    await state.product("projects.inactive", {
      directory: entries[3].directory,
      inactive: true,
    });
    await openSession(state, page, "tstv1-otk");
    await clipboard(page);
    const projects = [
      "Add project",
      "New program",
      "Show inactive projects",
      "Collapse projects",
    ];
    await rightClick(page, ".otk-inbox-scroll", true);
    expect(await groups(page)).toEqual([projects, appActions]);
    await pick(page, "Show inactive projects");
    await expect(
      page.locator(
        '.otk-inactive-projects [data-project$="/projects/luch"]',
      ),
    ).toBeVisible();
    await rightClick(page, ".otk-inbox-scroll", true);
    expect(await groups(page)).toEqual([[
      "Add project",
      "New program",
      "Hide inactive projects",
      "Collapse projects",
    ], appActions]);
    await pick(page, "Hide inactive projects");
    // D80 / 2.114: the disclosure retains its controlled region but hides it
    // and releases the collapsed rows.
    const inactive = page.locator(".otk-inactive-projects");
    await expect(page.locator(".otk-inactive-toggle")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await expect(inactive).toHaveAttribute("hidden", "");
    await expect(
      page.getByRole("region", { name: "Inactive projects", exact: true }),
    ).toHaveCount(0);
    await expect(inactive.locator("[data-project]")).toHaveCount(0);
    await rightClick(
      page,
      '[data-project$="/projects/otk"] .otk-project-open',
    );
    expect(await groups(page)).toEqual([
      ["Move up", "Move down", "Move to program...", "Mark inactive"],
    ]);
    const projectMenu = contextMenu(page);
    await expect(projectMenu.getByRole("menuitem", { name: "Move up" }))
      .toBeDisabled();
    await expect(projectMenu.getByRole("menuitem", { name: "Move down" }))
      .toBeEnabled();
    await dismiss(page);
    await rightClick(page, ".otk-inbox-scroll", true);
    await pick(page, "Add project");
    await page.getByRole("dialog", { name: "Add project", exact: true })
      .getByRole("button", { name: "Advanced", exact: true }).click();
    await expect(
      page.getByRole("dialog", { name: "Add project", exact: true }).locator(
        "input[name=directory]",
      ),
    ).toBeVisible();
    await expect(page.getByLabel("Scanned projects", { exact: true }))
      .toBeAttached();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await rightClick(page, ".otk-inbox-scroll", true);
    await pick(page, "Collapse projects");
    await expect(page.locator(".otk-project-inbox")).toHaveAttribute(
      "data-collapsed",
      "true",
    );
    expect((await state.product("prefs.get", {})).shellLayout.leftCollapsed)
      .toBe(true);
    await page.locator(".otk-corner-left").click();
    await expect(page.locator(".otk-project-inbox")).toHaveAttribute(
      "data-collapsed",
      "false",
    );
    const search = page.getByRole("searchbox", {
      name: "Search sessions by title",
      exact: true,
    });
    for (let n = 0; n < 2; n++) {
      await rightClick(page, ".otk-panel-content", true);
      expect(await groups(page)).toEqual([[
        "New session",
        "Find a session",
        "Collapse right panel",
      ], appActions.slice(1)]);
      await pick(page, "Find a session");
      await expect(contextMenu(page)).toHaveCount(0);
      await expect(search).toBeFocused();
    }
    await search.pressSequentially("not-present");
    await expect(page.locator(".otk-session-row")).toHaveCount(0);
    await search.fill("");
    await expect(page.locator(".otk-session-row").first()).toBeVisible();
    await rightClick(page, ".otk-panel-content", true);
    await pick(page, "Collapse right panel");
    await expect(page.locator(".otk-app")).toHaveAttribute(
      "data-right-collapsed",
      "true",
    );
    expect((await state.product("prefs.get", {})).shellLayout.rightCollapsed)
      .toBe(true);
    await page.locator(".otk-corner-right").click();
    await expect(page.locator(".otk-app")).toHaveAttribute(
      "data-right-collapsed",
      "false",
    );
    const before =
      (await state.observe<{ entries: unknown[] }>()).entries.length;
    await rightClick(page, ".otk-panel-content", true);
    await pick(page, "New session");
    await expect(page).not.toHaveURL(/\/tstv1-otk$/);
    await expect(promptBox(page)).toBeVisible();
    await expect(page.getByRole("region", { name: "New session", exact: true }))
      .toBeVisible();
    await expect(
      page.getByRole("region", { name: "Message destination", exact: true })
        .getByRole("button", { name: "Discard", exact: true }),
    ).toBeVisible();
    expect((await state.observe<{ entries: unknown[] }>()).entries)
      .toHaveLength(before);
    const tasksBeforeAdd = await state.product("tasks.list", {
      directory: state.directory,
    });
    await openSession(state, page, "tstv1-otk");
    await rightClick(page, ".otk-messages", true);
    expect(await groups(page)).toEqual([sessionActions, appActions]);
    await pick(page, "Copy session title");
    await copied(page, "Execution");
    await rightClick(page, ".otk-user-bubble");
    expect(await groups(page)).toEqual([["Copy prompt"]]);
    await pick(page, "Copy prompt");
    await copied(page, "Transcript for otk");
    const prompt = promptBox(page);
    await prompt.fill("Keep this prompt");
    await rightClick(page, ".otk-prompt-actions", true);
    expect(await groups(page)).toEqual([
      composerInputActions,
      appActions,
    ]);
    await pick(page, "Edit prompt");
    await expect(page.locator("dialog[open] textarea")).toHaveValue(
      "Keep this prompt",
    );
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expectPrompt(prompt, "Keep this prompt");
    await rightClick(page, ".otk-prompt-actions", true);
    const chooser = page.waitForEvent("filechooser");
    await pick(page, "Attach files");
    await (await chooser).setFiles({
      name: "area-attachment.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Area attachment bytes"),
    });
    await expect(
      page.locator(
        '.otk-prompt-pill button[aria-description$="area-attachment.txt"]',
      ),
    ).toBeVisible();
    await expect(page.locator(".otk-prompt-pill")).not.toContainText("reading");
    await openSession(state, page, "tstv1-second");
    await rightClick(page, '[data-session="tstv1-otk"]');
    await pick(page, "Open");
    await expect(page).toHaveURL(/\/tstv1-otk$/);
    await expect(page.locator('[data-message="otk-message"]')).toBeVisible();
    await rightClick(page, ".otk-messages", true);
    await pick(page, "Add to task...");
    await page.getByRole("button", { name: "New task...", exact: true })
      .click();
    await page.locator(".otk-tab input").press("Escape");
    await expect(page.locator(".otk-tab[data-kind=task]")).toHaveCount(
      tasksBeforeAdd.length + 1,
    );
    expect(
      (await state.product("tasks.list", { directory: state.directory })).some(
        (task) => task.sessions.includes("tstv1-otk"),
      ),
    ).toBe(true);
  },
);
