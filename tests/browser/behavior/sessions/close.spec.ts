// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test as ordinary } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/composer.ts";
import { expectPrompt } from "../../support/prompt.ts";
import {
  activity,
  contextMenu,
  sessionContext,
  visibleOnScreen,
} from "../../pages/sessions.ts";

test.use({ profile: "contract-sessions-close" });
test("sessions.close-surfaces-membership-and-mandatory-phantom", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await openSession(state, page, "tstv1-otk");
  for (
    const selector of [
      '[data-crumb="tstv1-otk"]',
      '[data-session="tstv1-otk"]',
      ".otk-user-bubble",
    ]
  ) {
    await sessionContext(page, selector);
    await expect(
      page.locator(`${contextMenu} [data-context-command="session.close"]`),
    ).toHaveText("Close session");
    await page.keyboard.press("Escape");
  }
  await sessionContext(page, '[data-crumb="tstv1-otk"]', "session.close");
  await expect(page).toHaveURL(/#project\//);
  await expect(page.locator('[data-tab="tstv1-otk"]')).toHaveCount(0);
  await expect(page.locator('[data-session="tstv1-otk"]')).toBeVisible();
  await page.locator('[data-session="tstv1-otk"]').click();
  await expect(page.locator('[data-tab="discovered"]')).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Delivery",
    sessions: ["tstv1-otk", "tstv1-second"],
  });
  await expect(page.locator(`[data-tab="${task.id}"]`)).toBeVisible();
  await page.locator('[data-session="tstv1-child"]').click();
  await expect(page).toHaveURL(/tstv1-otk\/tstv1-child$/);
  // Fix 4.2 answer 1: an open quiet child is a visible member of its group.
  await expect(page.locator('[data-crumb="tstv1-child"]')).toHaveAttribute(
    "aria-current",
    "page",
  );
  await sessionContext(page, '[data-session="tstv1-child"]', "session.close");
  await expect(page).toHaveURL(/tstv1-otk$/);
  await expect(page.locator('[data-crumb="tstv1-child"]')).toHaveCount(0);
  await expect(page.locator('[data-session="tstv1-child"]')).toBeVisible();
  expect(
    (await state.product("tasks.list", { directory: state.directory }))[0]
      .sessions,
  ).toEqual(["tstv1-otk", "tstv1-second"]);
  await sessionContext(page, '[data-session="tstv1-second"]', "session.close");
  await expect(page.locator('[data-crumb="tstv1-second"]')).toHaveCount(0);
  await expect(page.locator('[data-session="tstv1-second"]')).toBeVisible();
  expect(
    (await state.product("tasks.list", { directory: state.directory }))[0]
      .sessions,
  ).toEqual(["tstv1-otk", "tstv1-second"]);
  await expect(page).toHaveURL(/tstv1-otk$/);
  await activity(state, "tstv1-otk", "hold");
  await expect(page.locator(`[data-tab="${task.id}"] .otk-status-light`))
    .toHaveAttribute("data-state", "working");
  const originalURL = page.url();
  const confirmation = page.getByRole("dialog", {
    name: "Confirm action",
    exact: true,
  });
  await sessionContext(page, ".otk-user-bubble", "session.close");
  await confirmation.getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect(confirmation).toHaveCount(0);
  await expect(page).toHaveURL(originalURL);
  expect(
    (await state.product("tasks.list", { directory: state.directory }))[0]
      .sessions,
  ).toEqual(["tstv1-otk", "tstv1-second"]);
  await sessionContext(page, ".otk-user-bubble", "session.close");
  // Close releases only the view. Existing work stays on the owning task.
  await expect(confirmation).toContainText(
    "task will stay visible while it has known activity or an unseen finish",
  );
  await confirmation.getByRole("button", { name: "Continue", exact: true })
    .click();
  await expect(page).toHaveURL(/tstv1-second$/);
  const taskTab = page.locator(`[data-tab="${task.id}"]`);
  await visibleOnScreen(taskTab);
  await expect(page.locator('[data-tab="tstv1-otk"]')).toHaveCount(0);
  expect(
    (await state.product("tasks.list", { directory: state.directory }))[0]
      .sessions,
  ).toEqual(["tstv1-otk", "tstv1-second"]);
  await state.product("layout.patch", { rightCollapsed: true });
  await page.reload();
  await visibleOnScreen(taskTab);
  await expect(page).toHaveURL(/tstv1-second$/);
  await expect(page.locator(".otk-right-panel")).toBeHidden();
  await state.product("layout.patch", { rightCollapsed: false });
  await page.locator('[data-session="tstv1-otk"]').click();
  await expect(page).toHaveURL(/tstv1-otk$/);
  await sessionContext(page, '[data-crumb="tstv1-otk"]', "session.close");
  await confirmation.getByRole("button", { name: "Continue", exact: true })
    .click();
  await expect(page).toHaveURL(/tstv1-second$/);
  await visibleOnScreen(taskTab);
  await activity(state, "tstv1-otk", "release");
  await expect(taskTab.locator(".otk-status-light"))
    .toHaveAttribute("data-state", "finished");
  await state.product("sessions.seen", {
    sessionID: "tstv1-otk",
    terminal: (await state.product("sessions.finishes", {}))["tstv1-otk"] ?? 0,
  });
  await expect(page.locator('[data-tab="tstv1-otk"]')).toHaveCount(0);
  await visibleOnScreen(taskTab);
  await expect(taskTab.locator(".otk-status-light")).toHaveAttribute(
    "data-state",
    "none",
  );
  await state.product("layout.patch", { rightCollapsed: false });
  expect((await state.product("session.get", { sessionID: "tstv1-otk" })).id)
    .toBe("tstv1-otk");
  await page.locator('[data-session="tstv1-otk"]').click();
  await expect(page).toHaveURL(/tstv1-otk$/);
  await expect(taskTab).toHaveAttribute("aria-selected", "true");
});

ordinary("sessions.native-close-preserves-record-and-reopens", {
  tag: ["@sessions"],
}, async ({ state, page }) => {
  const s = await state.native<{ id: string; nativeID: string }>(
    "/session",
    "POST",
    { title: "Retained in opencode" },
  );
  await openSession(state, page, s.id);
  await sessionContext(page, `[data-crumb="${s.id}"]`, "session.close");
  await expect(page.locator('[data-tab="discovered"]')).toBeVisible();
  await expect(page.locator(`[data-session="${s.id}"]`)).toBeVisible();
  expect((await state.native<{ id: string }>(`/session/${s.id}`)).id).toBe(
    s.nativeID,
  );
  await page.locator(`[data-session="${s.id}"]`).click();
  await expect(page).toHaveURL(new RegExp(`${s.id}$`));
  await expect(page.locator('[data-tab="discovered"]')).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.keyboard.press("Control+k");
  await page.locator('[data-command="session.close"]').click();
  await expect(page.locator('[data-tab="discovered"]')).toHaveAttribute(
    "aria-selected",
    "false",
  );
  await expect(page).toHaveURL(/#project\//);
  expect((await state.native<{ id: string }>(`/session/${s.id}`)).id).toBe(
    s.nativeID,
  );
});

ordinary("sessions.close-all-nested-keeps-parent-records-and-drafts", {
  tag: ["@sessions"],
}, async ({ state, page }) => {
  const create = (title: string, parentID?: string) =>
    state.native<{ id: string; nativeID: string }>("/session", "POST", {
      title,
      ...(parentID ? { parentID } : {}),
    });
  const parent = await create("Planning session");
  const child = await create("Review helper", parent.nativeID);
  const grandchild = await create("Test helper", child.nativeID);
  const row = (id: string) => `[data-session=${JSON.stringify(id)}]`;
  const crumb = (id: string) =>
    page.locator(`[data-crumb=${JSON.stringify(id)}]`);
  const item = page.getByRole("menuitem", {
    name: "Close All Nested Sessions",
    exact: true,
  });
  const join = page.getByRole("button", {
    name: "Join the conversation",
    exact: true,
  });
  const frames = await wire(page);
  await page.setViewportSize({ width: 1500, height: 900 });
  await openSession(state, page, parent.id);
  await openSession(state, page, child.id);
  await join.click();
  await prompt(page).fill("Keep the child draft");
  await openSession(state, page, grandchild.id);
  await join.click();
  await prompt(page).fill("Keep the grandchild draft");
  await sessionContext(page, row(grandchild.id));
  await expect(item).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(crumb(parent.id)).toBeVisible();
  await expect(crumb(child.id)).toBeVisible();
  await expect(crumb(grandchild.id)).toBeVisible();
  const disclosure = page.getByRole("button", {
    name: "Child sessions of Planning session",
  });
  await disclosure.click();
  await expect(page.locator(row(grandchild.id))).toHaveCount(0);
  await sessionContext(page, row(parent.id));
  await expect(item).toHaveAccessibleDescription(/keep.*draft/i);
  const label = item.getByText("Close All Nested Sessions", { exact: true });
  expect(await label.evaluate((node) => node.scrollWidth <= node.clientWidth))
    .toBe(true);
  await item.click();
  await expect(page).toHaveURL(new RegExp(`${parent.id}$`));
  await expect(crumb(parent.id)).toHaveAttribute("aria-current", "page");
  await expect(crumb(child.id)).toHaveCount(0);
  await expect(crumb(grandchild.id)).toHaveCount(0);
  expect(
    frames.sent.filter(({ frame }) =>
      frame.method === "sessions.opened" && frame.params?.opened === false
    ).map(({ frame }) => frame.params!.sessionID).sort(),
  ).toEqual([child.id, grandchild.id].sort());
  await page.reload();
  await expect(crumb(parent.id)).toHaveAttribute("aria-current", "page");
  await expect(crumb(child.id)).toHaveCount(0);
  await expect(crumb(grandchild.id)).toHaveCount(0);
  await disclosure.click();
  await openSession(state, page, child.id);
  await join.click();
  await expectPrompt(prompt(page), "Keep the child draft");
  await openSession(state, page, grandchild.id);
  await join.click();
  await expectPrompt(prompt(page), "Keep the grandchild draft");
  for (const id of [parent.id, child.id, grandchild.id]) {
    expect((await state.product("session.get", { sessionID: id })).id).toBe(id);
  }
});
