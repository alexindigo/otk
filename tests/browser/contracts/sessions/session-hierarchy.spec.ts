// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { activity, collapsed, visibleOnScreen } from "../../pages/sessions.ts";

const child = "tstv1-family-0", root = "tstv1-otk";
const tabSelector = (id: string) => `[data-tab=${JSON.stringify(id)}]`;
async function parentTask(state: TestState) {
  const tasks = (await state.product("tasks.list", {
    directory: state.directory,
  })).filter((task) => task.sessions.includes(root));
  expect(tasks).toHaveLength(1);
  return tasks[0];
}

test.use({ profile: "contract-sessions-family" });
test("sessions.foreign-helper-project-does-not-inherit-its-root-run", {
  tag: ["@sessions", "@attention", "@contracts"],
}, async ({ isolatedState: state, page }) => {
  const { directory, sessionID } = await state.controller.call<{
    directory: string;
    sessionID: string;
  }>("scenario", {
    lease: state.lease.lease,
    action: "hold",
    target: "foreign-helper-project",
  });
  const task = await parentTask(state);
  await page.goto(`${state.url}/#/local/${root}/${sessionID}`);
  const project = (path: string) =>
    page.locator(`.otk-project-row[data-project=${JSON.stringify(path)}]`);
  await expect(project(state.directory)).toHaveAttribute(
    "data-rollup",
    "working",
  );
  await expect(project(state.directory).locator('time[data-tone="muted"]'))
    .toHaveCount(1);
  await expect(project(directory)).toHaveAttribute("data-rollup", "none");
  await expect(project(directory).locator('time[data-tone="muted"]'))
    .toHaveCount(0);
  await expect(page.locator(tabSelector(task.id))).toHaveAttribute(
    "aria-selected",
    "true",
  );
  // 2.179: a reload must not turn the task's foreign listing into shell work.
  await page.reload();
  await expect(page.locator(`${tabSelector(task.id)} .otk-status-light`))
    .toHaveAttribute("data-state", "working");
  await expect(project(directory)).toHaveAttribute("data-rollup", "none");
});

test.describe("saved anchors after ancestry changes", () => {
  test.use({ profile: "contract-menus-inbox" });
  test("sessions.helper-only-group-has-no-task-tab", {
    tag: ["@sessions", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    const human = "tstv1-r2-session-1", changed = "tstv1-otk";
    const create = (name: string, sessionID: string) =>
      state.product("tasks.create", {
        directory: state.directory,
        name,
        sessions: [sessionID],
      });
    const task = await create("Parent task", human);
    const helperOnly = await create("Legacy helper-only group", changed);
    // Create valid saved roots first, then change the native ancestry. This
    // reproduces the old row without asking today's RPC to accept a helper.
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "hold",
      sessionID: "tstv1-crumb-path",
    });
    await page.goto(`${state.url}/#/local/${human}/${changed}`);
    await expect(page.locator(tabSelector(task.id))).toHaveAttribute(
      "aria-selected",
      "true",
    );
    for (const id of [helperOnly.id, human, changed]) {
      await expect(page.locator(tabSelector(id))).toHaveCount(0);
    }
    await expect(page.locator(`[data-crumb=${changed}]`)).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      (await state.product("tasks.list", { directory: state.directory }))
        .find(({ id }) => id === helperOnly.id)?.sessions,
    ).toEqual([changed]);
  });
});

test("sessions.hierarchy-cross-checkout-mandatory-root-and-task-scope", {
  tag: ["@sessions", "@attention", "@contracts"],
}, async ({ isolatedState: state, page }, info) => {
  const { entries } = await state.observe<
    { entries: { id: string; directory: string }[] }
  >();
  const directory = entries.find((entry) => entry.id === child)!.directory;
  const task = await parentTask(state);
  // D104: only an Open ancestor has a link on the task trail.
  await state.product("sessions.opened", { sessionID: root, opened: true });
  const tab = (id: string) => page.locator(tabSelector(id));
  const orientation = async (
    anchor: string,
    session: string,
    title: string,
  ) => {
    const selected = tab(anchor);
    await visibleOnScreen(selected);
    await expect(selected).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('.otk-task-list [aria-selected="true"]'))
      .toHaveCount(1);
    const current = page.locator(
      `[data-crumb=${JSON.stringify(session)}]`,
    );
    await visibleOnScreen(current);
    await expect(current.locator(".otk-trail-title")).toHaveText(title);
    await expect(page.locator(".otk-open-session-title")).toHaveCount(0);
    await expect(current).toHaveAttribute("aria-current", "page");
    const geometry = await current.evaluate((node) => {
      const strip = node.closest(".otk-breadcrumb-row")!;
      const active = node.closest(".otk-project-tabs")!.querySelector(
        '[role="tab"][aria-selected="true"]',
      )!;
      const a = node.querySelector(".otk-status-light")!
          .getBoundingClientRect(),
        n = node.querySelector(".otk-trail-title")!.getBoundingClientRect(),
        s = strip.getBoundingClientRect();
      const label = node.querySelector(".otk-trail-title")!;
      return {
        fontStyle: getComputedStyle(active).fontStyle,
        currentStyle: getComputedStyle(label).fontStyle,
        centered: Math.abs(a.y + a.height / 2 - n.y - n.height / 2),
        contained: n.left >= s.left && n.right <= s.right && n.top >= s.top &&
          n.bottom <= s.bottom,
        labelFits: label.scrollWidth <= label.clientWidth + 1,
      };
    });
    expect(geometry).toEqual({
      fontStyle: "normal",
      currentStyle: "normal",
      centered: 0,
      contained: true,
      labelFits: true,
    });
  };
  const capture = async (
    stateName: string,
    anchor?: string,
    session?: string,
    title?: string,
  ) => {
    for (
      const [theme, label] of [["otk-dark", "dark"], ["otk-light", "linen"], [
        "otk-light-stone",
        "stone",
      ]]
    ) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      if (anchor && session && title) await orientation(anchor, session, title);
      await page.screenshot({
        path: info.outputPath(`sh1-${label}-${stateName}.png`),
        fullPage: true,
        animations: "disabled",
      });
    }
  };
  await state.product("layout.patch", {
    leftCollapsed: true,
    rightCollapsed: true,
  });
  await page.goto(state.url);
  // 2.47: an explicit checkout/attention target retains its helper identity.
  // D69/D70: the exact helper view lives in its parent's saved task even
  // across checkouts; the task lamp aggregates its entire session subtree.
  // The repository's default and explicit parent link still resolve the root.
  await page.locator(
    `.otk-project-row[data-project=${
      JSON.stringify(directory)
    }] .otk-sidebar-lamp-action`,
  ).click();
  await expect(page).toHaveURL(new RegExp(`${child}$`));
  await page.goto(`${state.url}/#/local/${root}/${child}`);
  await orientation(task.id, child, "Moved child");
  await page.reload();
  await collapsed(page);
  await orientation(task.id, child, "Moved child");
  const taskLamp = tab(task.id).locator(".otk-status-light");
  await expect(taskLamp).toHaveAttribute(
    "data-state",
    "working",
  );
  await activity(state, child, "freeze");
  await expect(taskLamp).toHaveAttribute(
    "data-state",
    "blocked",
  );
  await page.reload();
  await collapsed(page);
  await orientation(task.id, child, "Moved child");
  // Observe the settlement on the task without viewing/acknowledging the
  // helper's finish directly.
  await page.getByRole("link", { name: "Execution", exact: true }).click();
  await orientation(task.id, root, "Execution");
  await activity(state, child, "release");
  await expect(taskLamp).toHaveAttribute(
    "data-state",
    "finished",
  );
  await page.reload();
  await orientation(task.id, root, "Execution");
  await page.goto(`${state.url}/#/local/${root}/${child}`);
  await orientation(task.id, child, "Moved child");
  const parentLink = page.getByRole("link", { name: "Execution", exact: true });
  await parentLink.click();
  await expect(page).toHaveURL(new RegExp(`${root}$`));
  await orientation(task.id, root, "Execution");
  await page.goto(`${state.url}/#/local/${root}/${child}`);
  await orientation(task.id, child, "Moved child");
  await expect(tab(child)).toHaveCount(0);
  await expect(parentLink).toHaveAttribute("href", `#/local/${root}`);
  await expect(tab(root)).toHaveCount(0);
  await activity(state, child, "hold");
  await page.goto(`${state.url}/#/local/${root}/tstv1-family-1`);
  await orientation(task.id, "tstv1-family-1", "Local sibling");
  await page.reload();
  await orientation(task.id, "tstv1-family-1", "Local sibling");
  await capture("repo", task.id, "tstv1-family-1", "Local sibling");
  await page.goto(`${state.url}/#/local/${root}/${child}`);
  await orientation(task.id, child, "Moved child");
  await parentLink.click();
  await expect(page).toHaveURL(new RegExp(`${root}$`));
  await orientation(task.id, root, "Execution");
  await page.goto(`${state.url}/#/local/${root}/${child}`);
  await orientation(task.id, child, "Moved child");
  await capture("local", task.id, child, "Moved child");
  await page.locator(".otk-settings-entry").click();
  const toggle = page.getByRole("checkbox", {
    name: "Tasks follow their parent across projects",
  });
  await expect(toggle).toHaveCount(0);
  // Existing stored values are accepted but cannot fork task ownership.
  await state.product("prefs.set", { key: "tasksFollowParent", value: true });
  await expect.poll(async () =>
    (await state.product("prefs.get", {})).tasksFollowParent
  ).toBe(true);
  await page.getByRole("button", { name: "Close settings", exact: true })
    .click();
  await visibleOnScreen(tab(task.id));
  await expect(tab(task.id)).toHaveAttribute("aria-selected", "true");
  await expect(tab(child)).toHaveCount(0);
  await visibleOnScreen(page.locator(`[data-crumb=${child}]`));
  await page.reload();
  await collapsed(page);
  await visibleOnScreen(tab(task.id));
  await expect(tab(task.id)).toHaveAttribute("aria-selected", "true");
  await orientation(task.id, child, "Moved child");
  await capture("follow", task.id, child, "Moved child");
  await state.product("prefs.set", { key: "tasksFollowParent", value: false });
  await expect.poll(async () =>
    (await state.product("prefs.get", {})).tasksFollowParent
  ).toBe(false);
  await orientation(task.id, child, "Moved child");
  await expect(tab(root)).toHaveCount(0);
  await expect(tab(child)).toHaveCount(0);
});
