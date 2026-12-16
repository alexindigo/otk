// SPDX-License-Identifier: LGPL-3.0-only
import { expect, type Page } from "@playwright/test";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  newSessionInTask,
  seedSessionTask,
  taskCrumb,
} from "../../pages/crumbs.ts";
import { seed } from "../../pages/attention.ts";
import { cssLength } from "../../pages/css-length.ts";
import { promptBox } from "../../support/prompt.ts";

test.use({ profile: "sessions-tasks" });

const outlet = (page: Page) =>
  page.getByRole("list", { name: "Sessions in Editor", exact: true });
const member = (page: Page, id: string) =>
  outlet(page).locator(`[data-task-member=${JSON.stringify(id)}]`);
const more = (page: Page) =>
  outlet(page).getByRole("button", { name: /^\d+ more$/ });
const collapsed = { leftCollapsed: false, rightCollapsed: true };
const transcriptTop = (page: Page) =>
  page.locator(".otk-transcript-viewport").evaluate((el) =>
    el.getBoundingClientRect().top
  );

async function holdRun(state: TestState, id: string) {
  const { gate } = await state.queue(["Synthetic editor output"], "held");
  const prompt = "Synthetic editor run in progress";
  await state.product("session.prompt", {
    sessionID: id,
    mode: "normal",
    parts: [{ kind: "text", text: prompt }],
  });
  await expect.poll(async () => {
    const { requests } = await state.observe<{ requests: unknown[] }>();
    return requests.some((request) => {
      const body = JSON.stringify(request);
      return body.includes(prompt) &&
        !body.includes("Generate a title for this conversation:");
    });
  }).toBe(true);
  return () => state.release(gate);
}

async function editor(state: TestState, count: number) {
  const titles = [
    "Original QML editor design and plugin notes for the workbench",
    "Controller matching and project synchronization verification",
    "Integration coverage for multimonitor layout changes",
    "Performance review of the plugin startup and cache",
    "Selected editor playground and documentation decisions",
  ].slice(0, count);
  const roots = [];
  for (const title of titles) roots.push(await seed(state, title));
  await state.product("tasks.create", {
    name: "Editor",
    directory: state.directory,
    sessions: roots.map(({ id }) => id),
  });
  return { roots, titles };
}

async function narrow(page: Page, state: TestState) {
  await page.setViewportSize({ width: 800, height: 850 });
  const data = await editor(state, 5);
  // D103: "I need to be able to close them, and open them." This fixture
  // exercises overflow with five open members, not five assigned sessions.
  for (const { id: sessionID } of data.roots) {
    await state.product("sessions.opened", { sessionID, opened: true });
  }
  await openSession(state, page, data.roots[4].id, collapsed);
  return data;
}

test("sessions.task-members-single-is-just-current-crumb", {
  tag: ["@sessions"],
}, async ({ isolatedState: state, page }) => {
  const { roots: [only] } = await editor(state, 1);
  await openSession(state, page, only.id, collapsed);
  await expect(taskCrumb(page, only.id)).toHaveAttribute(
    "aria-current",
    "page",
  );
  // One crumb row: a singleton uses the same template and needs no More.
  await expect(outlet(page).getByRole("link")).toHaveCount(1);
  await expect(more(page)).toHaveCount(0);
  await expect(newSessionInTask(page)).toBeVisible();
});

test("sessions.task-members-narrow-folds-only-idle", {
  tag: ["@sessions"],
}, async ({ isolatedState: state, page }) => {
  const { roots, titles } = await narrow(page, state);
  const release = await holdRun(state, roots[0].id);
  try {
    await expect(member(page, roots[0].id).locator(".otk-status-light"))
      .toHaveAttribute("data-state", "working");
    await expect(member(page, roots[0].id)).toBeInViewport();
    await expect(member(page, roots[4].id)).toBeInViewport();
    await expect(more(page)).toHaveAccessibleName("3 more");
    await expect(more(page).locator(".otk-status-light")).toHaveCount(0);
    await more(page).click();
    const menu = page.getByRole("menu", { name: "More sessions in Editor" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem")).toHaveCount(3);
    for (const [i, title] of titles.slice(1, 4).entries()) {
      await expect(menu.getByRole("menuitem").nth(i)).toHaveAccessibleName(
        title,
      );
    }
  } finally {
    await release();
  }
});

test("sessions.task-members-more-selection-becomes-visible", {
  tag: ["@sessions"],
}, async ({ isolatedState: state, page }) => {
  const { roots, titles } = await narrow(page, state);
  await more(page).click();
  const menu = page.getByRole("menu", { name: "More sessions in Editor" });
  await menu.getByRole("menuitem", { name: titles[2] }).click();
  await expect(page).toHaveURL(new RegExp(`${roots[2].id}$`));
  await expect(menu).toBeHidden();
  await expect(member(page, roots[2].id)).toBeInViewport();
  await expect(taskCrumb(page, roots[2].id)).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("sessions.task-members-contain-only-selected-ancestry", {
  tag: ["@sessions"],
}, async ({ isolatedState: state, page }) => {
  const { roots: [first, second] } = await editor(state, 2);
  const helper = await seed(state, "Helper findings", first.nativeID);
  // D104: "If its child parent is opened - it is expected." The helper
  // itself is only viewed, so it is current but does not acquire an Open mark.
  for (const { id: sessionID } of [first, second]) {
    await state.product("sessions.opened", { sessionID, opened: true });
  }
  await openSession(state, page, helper.id, collapsed);
  // One crumb row: ancestry stays ordered and is no longer nested in a member.
  const ancestry = outlet(page).locator('[data-crumb-path="true"]');
  await expect(ancestry).toHaveCount(2);
  await expect(ancestry.nth(0)).toHaveAttribute("data-crumb", first.id);
  await expect(ancestry.nth(1)).toHaveAttribute("data-crumb", helper.id);
  await expect(taskCrumb(page, helper.id)).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(taskCrumb(page, first.id)).not.toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(member(page, second.id)).toBeInViewport();
  await taskCrumb(page, first.id).click();
  await expect(taskCrumb(page, first.id)).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("sessions.task-members-crumb-control-insets", {
  tag: ["@sessions"],
}, async ({ isolatedState: state, page }) => {
  const { roots } = await narrow(page, state);
  const release = await holdRun(state, roots[0].id);
  try {
    const working = taskCrumb(page, roots[0].id);
    await expect(working.locator(".otk-status-light"))
      .toHaveAttribute("data-state", "working");
    for (const control of [working, more(page)]) {
      const inset = await cssLength(control, "--space-2");
      for (const state of ["rest", "hover", "focus"]) {
        if (state === "hover") await control.hover();
        if (state === "focus") {
          await page.mouse.move(0, 0);
          await page.keyboard.press("Tab");
          await control.focus();
        }
        const gaps = await control.evaluate((el) => {
          const control = el.getBoundingClientRect();
          const content = Array.from(
            el.children,
            (node) => node.getBoundingClientRect(),
          ).filter((box) => box.width > 0);
          return [
            Math.min(...content.map((box) => box.left)) - control.left,
            control.right - Math.max(...content.map((box) => box.right)),
          ];
        });
        expect(Math.abs(gaps[0] - gaps[1]), state).toBeLessThanOrEqual(1);
        expect(Math.min(...gaps), state).toBeGreaterThanOrEqual(inset - 0.5);
      }
    }
  } finally {
    await release();
  }
});

test("sessions.task-members-discovered-has-no-outlet", {
  tag: ["@sessions"],
}, async ({ isolatedState: state, page }) => {
  await editor(state, 2);
  const independent = await seed(state, "External review");
  await openSession(state, page, independent.id, collapsed);
  await expect(taskCrumb(page, independent.id)).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(outlet(page)).toHaveCount(0);
  await expect(newSessionInTask(page)).toHaveCount(0);
});

test("sessions.task-members-keep-working-root-visible", {
  tag: ["@sessions"],
}, async ({ isolatedState: state, page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const first = await seed(state, "Original editor session");
  const task = await seedSessionTask(state, first.id, "Editor");
  const storage = async () =>
    (await state.product("tasks.list", { directory: state.directory }))
      .find(({ id }) => id === task.id)?.sessions;
  await openSession(state, page, first.id, collapsed);
  // D103: "I need to be able to close them, and open them."
  await state.product("sessions.opened", { sessionID: first.id, opened: true });
  const release = await holdRun(state, first.id);
  try {
    await expect(taskCrumb(page, first.id).locator(".otk-status-light"))
      .toHaveAttribute("data-state", "working");
    await expect(outlet(page).getByRole("link")).toHaveCount(1);
    await expect(more(page)).toHaveCount(0);
    const top = await transcriptTop(page);
    await newSessionInTask(page).click();
    await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
    expect((await storage())?.length).toBe(1);
    await state.queue(["ok"]);
    await promptBox(page).fill("Materialize member 2");
    await promptBox(page).press("Enter");
    await expect.poll(async () => (await storage())?.length).toBe(2);
    const ids = (await storage())!;
    const [old, added] = ids;
    expect(old).toBe(first.id);
    await expect(taskCrumb(page, added)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(member(page, old), "the working root remains visible after +")
      .toBeInViewport();
    await expect(member(page, added)).toBeInViewport();
    await expect(member(page, old).locator(".otk-status-light"))
      .toHaveAttribute("data-state", "working");
    await expect(taskCrumb(page, added)).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      await outlet(page).locator("[data-task-member]").evaluateAll(
        (rows) => rows.map((row) => row.getAttribute("data-task-member")),
      ),
    ).toEqual(ids);
    await expect(outlet(page).getByRole("tab")).toHaveCount(0);
    expect(await transcriptTop(page)).toBe(top);
    await taskCrumb(page, old).click();
    await expect(page).toHaveURL(new RegExp(`${old}$`));
    await expect(taskCrumb(page, old)).toHaveAttribute("aria-current", "page");
    await taskCrumb(page, added).click();
    await expect(taskCrumb(page, added)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await taskCrumb(page, old).click();
    await expect(taskCrumb(page, old)).toHaveAttribute("aria-current", "page");
    expect(await storage()).toEqual(ids);
    await page.reload();
    await expect(taskCrumb(page, old)).toHaveAttribute("aria-current", "page");
    await expect(member(page, added)).toBeInViewport();
  } finally {
    await release();
  }
});

test(
  "sessions.task-members-captured-placement",
  { tag: ["@sessions"] },
  async ({
    isolatedState: state,
    page,
  }) => {
    const frames = await wire(page);
    const first = await seed(state, "Original editor session");
    const task = await seedSessionTask(state, first.id, "Editor");
    await state.product("prefs.set", {
      key: "keymap",
      value: { "session.new": "Ctrl+Alt+N" },
    });
    await openSession(state, page, first.id, {
      leftCollapsed: false,
      rightCollapsed: true,
    });
    const tab = page.locator(`[data-tab=${JSON.stringify(task.id)}]`);
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await page.evaluate(() => {
      const seen: string[] = [];
      new MutationObserver((changes) => {
        for (const { addedNodes } of changes) {
          for (const node of Array.from(addedNodes)) {
            if (
              node instanceof Element &&
              (node.matches('[data-tab="discovered"]') ||
                node.querySelector('[data-tab="discovered"]'))
            ) {
              seen.push("discovered");
            }
          }
        }
      }).observe(document, { childList: true, subtree: true });
      Object.assign(window, { taskMembersTrace: seen });
    });
    const sent = frames.sent.length;
    await newSessionInTask(page).click();
    await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
    await state.queue(["ok"]);
    await promptBox(page).fill("Create via +");
    await promptBox(page).press("Enter");
    const members = async () =>
      (await state.product("tasks.list", {
        directory: state.directory,
      })).find(({ id }) => id === task.id)!.sessions;
    await expect.poll(async () => (await members()).length).toBe(2);
    const [old, added] = await members();
    expect(old).toBe(first.id);
    await expect(taskCrumb(page, added)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Control+Alt+n");
    await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
    await state.queue(["ok"]);
    await promptBox(page).fill("Create via shortcut");
    await promptBox(page).press("Enter");
    await expect.poll(async () => (await members()).length).toBe(3);
    await expect(taskCrumb(page, (await members())[2])).toHaveAttribute(
      "aria-current",
      "page",
    );
    await page.getByRole("button", { name: "Search commands", exact: true })
      .click();
    await page.locator("input[name=command-search]").fill("New session");
    await page.locator('[data-command="session.new"]').click();
    await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
    await state.queue(["ok"]);
    await promptBox(page).fill("Create via palette");
    await promptBox(page).press("Enter");
    await expect.poll(async () => (await members()).length).toBe(4);
    await expect(taskCrumb(page, (await members())[3])).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect((await members()).slice(0, 2)).toEqual([old, added]);
    expect(await page.evaluate(() => Reflect.get(window, "taskMembersTrace")))
      .toEqual([]);
    expect(
      frames.sent.slice(sent).filter(({ frame }) =>
        frame.method === "tasks.createSession" ||
        frame.method === "tasks.addSession" ||
        frame.method === "session.create"
      ).map(({ frame }) => [frame.method, { taskID: frame.params?.taskID }]),
    ).toEqual([
      ["tasks.createSession", { taskID: task.id }],
      ["tasks.createSession", { taskID: task.id }],
      ["tasks.createSession", { taskID: task.id }],
    ]);
  },
);
