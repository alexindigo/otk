// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test as ordinary } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { taskCrumb } from "../../pages/crumbs.ts";
import {
  chips,
  completeUpload,
  holdUploads,
  pendingChips,
  prompt,
  readyChips,
  upload,
} from "../../pages/composer.ts";
import { expectPrompt } from "../../support/prompt.ts";
import {
  activity,
  contextMenu,
  sessionContext,
  viewByUrl,
  visibleOnScreen,
} from "../../pages/sessions.ts";

test.use({ profile: "contract-sessions-close" });

test("sessions.D103-project-lamp-reveals-without-opening", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const urgent = "tstv1-otk", open = "tstv1-second";
  await state.product("tasks.create", {
    directory: state.directory,
    name: "Editor",
    sessions: [urgent, open],
  });
  await state.product("sessions.opened", { sessionID: open, opened: true });
  await state.product("sessions.opened", { sessionID: urgent, opened: false });
  await activity(state, urgent, "hold");
  await activity(state, urgent, "freeze");
  const frames = await wire(page);
  await openSession(state, page, open);
  const project = page.locator(
    `.otk-project-row[data-project=${JSON.stringify(state.directory)}]`,
  );
  await expect(taskCrumb(page, urgent)).toHaveCount(0);
  await project.locator(".otk-sidebar-lamp-action").click();
  await expect(taskCrumb(page, urgent)).toHaveAttribute("aria-current", "page");
  await project.locator(".otk-project-open").click();
  await expect(taskCrumb(page, open)).toHaveAttribute("aria-current", "page");
  await expect(taskCrumb(page, urgent)).toHaveCount(0);
  expect(
    frames.sent.filter(({ frame }) =>
      frame.method === "sessions.opened" && frame.params?.opened === true
    ),
  ).toEqual([]);
  const { inbox } = await state.product("inbox.get", {});
  expect(
    Object.values(inbox.entities ?? {}).some((row) =>
      row.kind === "session" && row.id === urgent && row.opened
    ),
  ).toBe(false);
});

test("sessions.D103-close-last-member-keeps-task-home-and-reopens", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const root = "tstv1-otk", closed = "tstv1-second";
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Editor",
    sessions: [root, closed],
  });
  await state.product("prefs.set", { key: "theme", value: "otk-dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  const frames = await wire(page);
  const tab = page.locator(`[data-tab="${task.id}"]`);
  const panelRow = page.locator(`[data-session="${root}"]`);
  await openSession(state, page, root);
  await taskCrumb(page, root).click();
  await expect.poll(async () => {
    const { inbox } = await state.product("inbox.get", {});
    return Object.values(inbox.entities ?? {}).some((row) =>
      row.kind === "session" && row.id === root && row.opened
    );
  }).toBe(true);
  await taskCrumb(page, root).blur();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath("d103-before.png") });
  frames.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "sessions.opened" &&
    request.params?.sessionID === root && request.params.opened === false
  );
  try {
    await sessionContext(page, `[data-crumb="${root}"]`, "session.close");
    await expect.poll(() => frames.held.length).toBe(1);
    await expect(taskCrumb(page, root)).toHaveCount(0);
    await expect(taskCrumb(page, closed)).toHaveCount(0);
    await expect(page).toHaveURL(/#project\//);
    await expect(tab).toHaveAttribute("aria-selected", "true");
  } finally {
    frames.release();
  }
  await page.reload();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(taskCrumb(page, root)).toHaveCount(0);
  await expect(panelRow).toBeVisible();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath("d103-after.png") });
  await viewByUrl(state, page, closed);
  await tab.click();
  await expect(page).toHaveURL(/#project\//);
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(taskCrumb(page, closed)).toHaveCount(0);
  await panelRow.click();
  await expect(taskCrumb(page, root)).toHaveAttribute("aria-current", "page");
  await expect.poll(async () => {
    const { inbox } = await state.product("inbox.get", {});
    return Object.values(inbox.entities ?? {}).some((row) =>
      row.kind === "session" && row.id === root && row.opened
    );
  }).toBe(true);
  expect(
    (await state.product("tasks.list", { directory: state.directory }))[0]
      .sessions,
  ).toEqual([root, closed]);
  expect((await state.product("session.get", { sessionID: root })).id).toBe(
    root,
  );
});

for (const draft of [false, true]) {
  test(
    `sessions.task-close-before-opened-receipt-${draft ? "draft" : "empty"}`,
    {
      tag: ["@sessions", "@contracts", "@isolated"],
    },
    async ({ isolatedState: state, page }) => {
      const current = "tstv1-otk", next = "tstv1-second";
      const task = await state.product("tasks.create", {
        directory: state.directory,
        name: "Editor",
        sessions: [current, next],
      });
      await state.product("sessions.opened", { sessionID: next, opened: true });
      const frames = await wire(page);
      await openSession(state, page, current);
      await expect(taskCrumb(page, current)).toHaveAttribute(
        "aria-current",
        "page",
      );
      if (draft) await prompt(page).fill("Keep my unsent draft");
      frames.hold((frame, request) =>
        frame.t === "request.result" && request?.method === "sessions.opened" &&
        request.params?.sessionID === current && request.params.opened === false
      );
      try {
        await sessionContext(
          page,
          `[data-crumb="${current}"]`,
          "session.close",
        );
        await expect.poll(() => frames.held.length).toBe(1);
        await expect(taskCrumb(page, current)).toHaveCount(0);
        await expect(taskCrumb(page, next)).toHaveAttribute(
          "aria-current",
          "page",
          { timeout: 3_000 },
        );
        await expect(page.locator(`[data-tab="${task.id}"]`)).toHaveAttribute(
          "aria-selected",
          "true",
        );
      } finally {
        frames.release();
      }
      // D103: "Just a session, with session actions." Close keeps membership
      // without a root-only notice, and a closed background session cannot Close again.
      await page.locator(`[data-session="${current}"]`).click({
        button: "right",
      });
      await expect(page.locator(contextMenu)).toBeVisible();
      await expect(page.getByText(/Use Move to task\.\.\. to move it\./))
        .toHaveCount(0);
      await expect(
        page.locator(`${contextMenu} [data-context-command="session.close"]`),
      ).toHaveCount(0);
      await page.keyboard.press("Escape");
      expect(
        (await state.product("tasks.list", { directory: state.directory }))[0]
          .sessions,
      ).toEqual([current, next]);
      await openSession(state, page, current);
      await expectPrompt(prompt(page), draft ? "Keep my unsent draft" : "");
    },
  );
}

test("sessions.background-task-member-close-retains-membership", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const current = "tstv1-otk", background = "tstv1-second";
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Editor",
    sessions: [current, background],
  });
  await state.product("sessions.opened", {
    sessionID: background,
    opened: true,
  });
  await openSession(state, page, background);
  await openSession(state, page, current);
  await sessionContext(
    page,
    `[data-task-member="${background}"] button`,
    "session.close",
  );
  await expect(taskCrumb(page, current)).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.locator(`[data-task-member="${background}"]`))
    .toHaveCount(0); // D103: background roots are not exempt from Close.
  await expect(page.locator(`[data-session="${background}"]`)).toBeVisible();
  // D103: "Just a session, with session actions." A background root closes
  // without the root-only Move notice; it stays a member and can be reopened.
  await expect.poll(async () =>
    (await state.product("tasks.select", {
      id: task.id,
      preferred: background,
    }))?.sessionID
  ).not.toBe(background);
  await page.locator(`[data-session="${background}"]`).click({
    button: "right",
  });
  await expect(page.locator(contextMenu)).toBeVisible();
  await expect(page.getByText(/Use Move to task\.\.\. to move it\./))
    .toHaveCount(0);
  await expect(
    page.locator(`${contextMenu} [data-context-command="session.close"]`),
  ).toHaveCount(0);
  expect(
    (await state.product("tasks.list", { directory: state.directory })).find((
      { id },
    ) => id === task.id)?.sessions,
  )
    .toEqual([current, background]);
});

test("sessions.task-close-keeps-an-attachment-completed-during-confirmation", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const current = "tstv1-otk", next = "tstv1-second";
  await state.product("tasks.create", {
    directory: state.directory,
    name: "Editor",
    sessions: [current, next],
  });
  await state.product("sessions.opened", { sessionID: next, opened: true });
  await openSession(state, page, current);
  await holdUploads(page);
  await prompt(page).fill("Keep this draft and attachment");
  await upload(page, [{ name: "notes.txt", bytes: "bm90ZXM=" }]);
  await expect(pendingChips(page)).toHaveCount(1);
  await expect.poll(() =>
    page.evaluate(() => (globalThis as unknown as Window).composerReads.length)
  ).toBe(1);
  await activity(state, current, "hold");
  await sessionContext(page, `[data-crumb="${current}"]`, "session.close");
  const confirmation = page.getByRole("dialog", { name: "Confirm action" });
  await expect(confirmation).toContainText("Its task will stay visible");
  await completeUpload(page, 0);
  await expect(readyChips(page)).toHaveCount(1);
  await confirmation.getByRole("button", { name: "Continue" }).click();
  await expect(taskCrumb(page, next)).toHaveAttribute("aria-current", "page");
  await activity(state, current, "release");
  await openSession(state, page, current);
  await expectPrompt(prompt(page), /Keep this draft and attachment/);
  await expect(readyChips(page)).toHaveCount(1);
  await expect(chips(page)).toContainText("[File 1]");
});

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
  await state.product("sessions.opened", {
    sessionID: "tstv1-otk",
    opened: true,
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
  // D103: "Just a session, with session actions." A background root, like
  // a helper, must be open to Close. Keep this background Close probe valid.
  await state.product("sessions.opened", {
    sessionID: "tstv1-second",
    opened: true,
  });
  await expect(taskCrumb(page, "tstv1-second")).toBeVisible();
  await sessionContext(page, '[data-session="tstv1-second"]', "session.close");
  await expect(page.locator('[data-crumb="tstv1-second"]')).toHaveCount(0);
  await expect(page.locator('[data-session="tstv1-second"]')).toBeVisible();
  expect(
    (await state.product("tasks.list", { directory: state.directory }))[0]
      .sessions,
  ).toEqual(["tstv1-otk", "tstv1-second"]);
  await expect(page).toHaveURL(/tstv1-otk$/);
  await page.locator('[data-session="tstv1-second"]').click();
  await expect(page).toHaveURL(/tstv1-second$/);
  await page.locator('[data-session="tstv1-otk"]').click();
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
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Planning",
    sessions: [parent.id],
  });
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
  await crumb(parent.id).click();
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
  expect(
    (await state.product("tasks.list", { directory: state.directory }))
      .find(({ id }) => id === task.id)?.sessions,
  ).toEqual([parent.id]);
  for (const id of [parent.id, child.id, grandchild.id]) {
    expect((await state.product("session.get", { sessionID: id })).id).toBe(id);
  }
});
