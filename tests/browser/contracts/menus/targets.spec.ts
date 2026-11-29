// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import {
  clipboard,
  contextMenu,
  copied,
  dismiss,
  keyboardItem,
  menuLabels,
  panelActions,
  pick,
  rightClick,
} from "../../pages/menus.ts";
test.use({ profile: "contract-menus-inbox" });

test("menus.captured-session-task-and-project-effects", {
  tag: ["@menus", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await state.product("projects.visit", {
    directory: state.directory,
    active: true,
  });
  await openSession(state, page, "tstv1-otk");
  await clipboard(page);
  const spare = await state.product("tasks.create", {
    directory: state.directory,
    name: "Review",
  });
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Delivery",
  });
  await expect(page.locator(`[data-tab="${task.id}"]`)).toBeVisible();
  const expected = [
    "Add to task...",
    "Copy session title",
    "Close session",
  ];
  for (
    const [name, selector] of [[
      "chip",
      '[data-crumb="tstv1-otk"]',
    ], ["row", '[data-session="tstv1-otk"]']]
  ) {
    await rightClick(page, selector);
    expect(await menuLabels(page)).toEqual(
      name === "row"
        ? [...expected, ...panelActions]
        : name === "chip"
        ? ["Open link in new tab", "Copy link address", ...expected]
        : expected,
    );
    expect(
      await contextMenu(page).getByRole("menuitem").filter({
        hasText: "Add to task...",
      }).evaluateAll((items) =>
        items.map((el) => el.getAttribute("data-context-command"))
      ),
    ).toEqual(["task.add"]);
    await expect(contextMenu(page)).toBeFocused();
    await expect(contextMenu(page)).toHaveCSS("outline-style", "none");
    await pick(page, "Copy session title");
    await copied(page, "Execution");
    await expect(contextMenu(page)).toHaveCount(0);
  }
  await page.locator('[data-crumb="tstv1-otk"]').focus();
  for (const key of ["ContextMenu", "Shift+F10"]) {
    await page.keyboard.press(key);
    await expect(
      contextMenu(page).getByRole("menuitem", {
        name: "Open link in new tab",
        exact: true,
      }),
    ).toBeFocused();
    await page.keyboard.press("End");
    await expect(
      contextMenu(page).getByRole("menuitem", {
        name: "Close session",
        exact: true,
      }),
    ).toBeFocused();
    await dismiss(page);
    await expect(page.locator('[data-crumb="tstv1-otk"]')).toBeFocused();
  }
  await rightClick(page, '[data-session="tstv1-second"]');
  await pick(page, "Open");
  await expect(page).toHaveURL(/\/tstv1-second$/);
  await expect(page.locator('[data-message="second-message"]')).toBeVisible();
  await rightClick(page, '[data-session="tstv1-otk"]');
  await pick(page, "Add to task...");
  await page.getByRole("option", { name: "Delivery", exact: true }).click();
  await expect.poll(() =>
    page.locator('[data-session="tstv1-otk"]').evaluate((row) => {
      const items = Array.from(
        document.querySelectorAll(
          ".otk-project-session-tree [data-session-group],.otk-project-session-tree [data-session]",
        ),
      );
      return items.slice(0, items.indexOf(row)).filter((el) =>
        el.hasAttribute("data-session-group")
      ).at(-1)?.getAttribute("data-session-group");
    })
  ).toBe(task.id);
  await rightClick(page, '[data-session="tstv1-otk"]');
  expect(await menuLabels(page)).toEqual([
    "Open",
    "Move to task...",
    "Copy session title",
    "Close session",
    ...panelActions,
  ]);
  await pick(page, "Open");
  await expect(page).toHaveURL(/\/tstv1-otk$/);
  await expect(page.locator(`[data-tab="${task.id}"]`)).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await rightClick(page, '[data-session="tstv1-second"]');
  await pick(page, "Open");
  await expect(page.locator('[data-crumb="tstv1-second"]')).toBeVisible();
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "freeze",
  });
  await expect(page.locator(".otk-server-status")).toHaveAttribute(
    "aria-label",
    /agent service reconnecting/,
  );
  await rightClick(page, '[data-crumb="tstv1-second"]');
  expect(await menuLabels(page)).toContain("Add to task...");
  await pick(page, "Add to task...");
  await page.getByRole("button", { name: "New task...", exact: true }).click();
  await page.locator(".otk-tab input").press("Escape");
  await expect(page.locator(".otk-tab[data-kind=task]")).toHaveCount(3);
  expect(
    (await state.product("tasks.list", { directory: state.directory })).some(
      (t) => t.name === "Second session" && t.sessions.includes("tstv1-second"),
    ),
  ).toBe(true);
  await state.product("tasks.close", { id: spare.id });
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "thaw",
  });
  await expect(page.locator(".otk-server-status")).toHaveAttribute(
    "aria-label",
    /agent service connected/,
  );
  await rightClick(page, `[data-tab="${task.id}"]`);
  expect(await menuLabels(page)).toEqual(["Rename task", "Close task"]);
  await expect(contextMenu(page).getByRole("separator")).toHaveCount(1);
  await pick(page, "Rename task");
  await page.locator("input[name=taskName]").fill("Delivered");
  await page.locator("dialog button[type=submit]").click();
  await expect(page.locator(`[data-tab="${task.id}"]`)).toHaveAttribute(
    "aria-label",
    "Delivered",
  );
  expect(
    (await state.product("tasks.list", { directory: state.directory })).find(
      (t) => t.id === task.id,
    )?.name,
  ).toBe("Delivered");
  await rightClick(page, `[data-tab="${task.id}"]`);
  await pick(page, "Close task");
  await expect(page.locator(`[data-tab="${task.id}"]`)).toHaveCount(0);
  expect(
    (await state.product("tasks.list", { directory: state.directory })).find(
      (t) => t.id === task.id,
    )?.closed,
  ).toBe(true);
  await expect(page).toHaveURL(/\/tstv1-second$/);
  const project = '[data-project$="/projects/otk"] .otk-project-open';
  await rightClick(page, project);
  expect(await menuLabels(page)).toEqual([
    "Move up",
    "Move down",
    "Move to program...",
    "Mark inactive",
    "Add project",
    "New program",
    "Collapse projects",
  ]);
  await pick(page, "Mark inactive");
  await page.locator(".otk-inactive-toggle").click();
  await expect(page.locator('[data-project$="/projects/otk"]'))
    .toHaveAttribute("data-inactive", "true");
  await rightClick(page, project);
  expect(await menuLabels(page)).toEqual([
    "Move up",
    "Move down",
    "Move to program...",
    "Mark active",
    "Add project",
    "New program",
    "Hide inactive projects",
    "Collapse projects",
  ]);
  await pick(page, "Mark active");
  await expect(page.locator('[data-project$="/projects/otk"]'))
    .toHaveAttribute("data-inactive", "false");
});

test("menus.stale-task-and-session-commands-preserve-captured-identities", {
  tag: ["@menus", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await openSession(state, page, "tstv1-otk");
  await clipboard(page);
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Captured task",
  });
  await expect(page.locator(`[data-tab="${task.id}"]`)).toBeVisible();
  await page.locator(".otk-user-bubble .otk-text").evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  await rightClick(page, `[data-tab="${task.id}"]`);
  expect(await menuLabels(page)).toEqual(["Rename task", "Close task"]);
  await page.evaluate(() =>
    location.hash = location.hash.slice(0, location.hash.lastIndexOf("/") + 1) +
      "tstv1-atmosphera"
  );
  await expect(page).toHaveURL(/\/tstv1-atmosphera$/);
  await expect(contextMenu(page)).toHaveCount(0);
  expect(
    (await state.product("tasks.list", { directory: state.directory })).some(
      (value) => value.id === task.id,
    ),
  ).toBe(true);
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.evaluate(() =>
    location.hash = location.hash.slice(0, location.hash.lastIndexOf("/") + 1) +
      "tstv1-otk"
  );
  await expect(page).toHaveURL(/\/tstv1-otk$/);
  // D69 / 2.139: single sessions don't own persistent tabs. Capture the
  // original session from its Sessions row, which stays mounted in this project.
  await rightClick(page, '[data-session="tstv1-otk"]');
  // Right click completes before the owner's post-pointerup opening task.
  // Capture the original session action before changing the route.
  const copyTitle = contextMenu(page).getByRole("menuitem", {
    name: "Copy session title",
    exact: true,
  });
  await expect(copyTitle).toBeVisible();
  await page.evaluate(() =>
    location.hash = location.hash.slice(0, location.hash.lastIndexOf("/") + 1) +
      "tstv1-second"
  );
  await expect(page).toHaveURL(/\/tstv1-second$/);
  await expect(page.locator('[data-crumb="tstv1-second"][aria-current=page]'))
    .toBeVisible();
  await copyTitle.click();
  await copied(page, "Execution");
  await expect(page).toHaveURL(/\/tstv1-second$/);
});

test("menus.shared-menu-pointer-keyboard-focus-and-selection-isolation", {
  tag: ["@menus", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "hold",
    sessionID: "tstv1-crumb-path",
  });
  await page.goto(`${state.url}/#/local/tstv1-otk`);
  await expect(page.locator(".otk-breadcrumb-row")).toBeVisible();
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Compact menus",
    sessions: ["tstv1-r2-session-1"],
  });
  await page.locator(`[data-tab="${task.id}"]`).click();
  await expect(page.locator(".otk-subagents > button")).toBeVisible();
  await page.locator('[data-crumb="tstv1-otk"]').click();
  await rightClick(page, '[data-crumb="tstv1-otk"]');
  expect(await menuLabels(page)).toContain("Copy session title");
  await expect(contextMenu(page)).toBeFocused();
  await expect(contextMenu(page)).toHaveCSS("outline-style", "none");
  await page.keyboard.press("ArrowDown");
  await keyboardItem(contextMenu(page).getByRole("menuitem").first());
  await dismiss(page);
  for (const key of ["ContextMenu", "Shift+F10"]) {
    await page.keyboard.press(key);
    await keyboardItem(contextMenu(page).getByRole("menuitem").first());
    await dismiss(page);
  }
  await page.locator(".otk-user-bubble").evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(r);
  });
  await rightClick(page, `[data-tab="${task.id}"]`);
  expect(await menuLabels(page)).not.toContain("Copy");
  await dismiss(page);
  expect(await page.evaluate(() => !!getSelection()!.toString())).toBe(true);
  // D91: explicitly opened, seen helpers stay listed without Clear finished.
  const opened = "tstv1-r2-session-2";
  await state.product("sessions.opened", { sessionID: opened, opened: true });
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "release",
    sessionID: opened,
  });
  await state.product("sessions.acknowledge", {
    scope: "subtree",
    sessionID: opened,
  });
  for (
    const [trigger, menu, arrow, last] of [
      [
        '[data-project$="/projects/otk"] .otk-project-menu > button',
        ".otk-project-menu :popover-open [role=menu]",
        "ArrowDown",
        false,
      ],
      [
        ".otk-subagents > button",
        ".otk-subagents :popover-open [role=menu]",
        "ArrowUp",
        true,
      ],
    ] as const
  ) {
    await page.locator(trigger).click();
    const panel = page.locator(menu);
    await expect(panel).toBeFocused();
    await expect(panel).toHaveCSS("outline-style", "none");
    await page.keyboard.press(arrow);
    await keyboardItem(panel.getByRole("menuitem").nth(last ? -1 : 0));
    await page.keyboard.press("Escape");
    await expect(page.locator(":popover-open:not(.otk-popover-tooltip)"))
      .toHaveCount(0);
    await page.keyboard.press("Enter");
    const first = panel.getByRole("menuitem").first();
    await keyboardItem(first);
    if (last) {
      await expect(
        panel.getByRole("group", { name: /Opened \d+$/ })
          .locator(`[data-subagent="${opened}"]`),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Clear finished", exact: true }),
      )
        .toHaveCount(0);
    }
    await page.keyboard.press("Escape");
    await expect(page.locator(":popover-open:not(.otk-popover-tooltip)"))
      .toHaveCount(0);
    if (last) {
      const origin = page.locator(trigger);
      await expect(origin).toBeFocused();
      await page.keyboard.press("Enter");
      await keyboardItem(first);
      await page.keyboard.press("Tab");
      await expect(panel).toHaveCount(0);
      await expect(origin).toBeFocused();
    }
  }
});
