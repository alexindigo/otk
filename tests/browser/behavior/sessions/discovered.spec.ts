// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";
import {
  addCurrentSessionToTask,
  taskCrumb as crumb,
} from "../../pages/crumbs.ts";
import { pick, rightClick } from "../../pages/menus.ts";
import { visibleOnScreen } from "../../pages/sessions.ts";
import { taskTab, taskTabList } from "../../pages/task-strip.ts";

test.use({ profile: "sessions-tasks" });
const tag = ["@sessions", "@contracts", "@isolated"];
const tab = (page: Page) => taskTab(page, "discovered");
const row = (page: Page, id: string) =>
  page.locator(`.otk-right-panel [data-session=${JSON.stringify(id)}]`);
const choose = (page: Page, name: string) =>
  page.getByRole(
    name === "Discovered" || name === "New task..." ? "button" : "option",
    { name, exact: true },
  ).click();

test("sessions.discovered-is-the-last-regular-task-tab", { tag }, async ({
  isolatedState: state,
  page,
}) => {
  const resident = await seed(state, "Assigned root");
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Assigned task",
    sessions: [resident.id],
  });
  await openSession(state, page, resident.id);
  const assigned = taskTab(page, task.id);
  const discovered = tab(page);
  await expect(assigned).toHaveAttribute("aria-selected", "true");
  await expect(discovered).toHaveCount(0);

  const external = await seed(state, "External investigation");
  const { gate } = await state.queue(["Investigation complete."], "held");
  try {
    await state.product("session.prompt", {
      sessionID: external.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Investigate the reconnect." }],
    });
    await expect(discovered).toContainText(/Discovered\s*1/);
    await expect(discovered.locator(".otk-status-light")).toHaveAttribute(
      "data-state",
      "working",
    );
    const lane = taskTabList(page).locator(".otk-task-list");
    await expect(lane.getByRole("tab").last()).toHaveAttribute(
      "data-tab",
      "discovered",
    );
    await assigned.focus();
    await page.keyboard.press("Tab");
    await expect(discovered).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(discovered).toHaveAttribute("aria-selected", "true");
    const pane = page.getByRole("navigation", { name: "Discovered sessions" });
    await expect(pane.getByText("External investigation", { exact: true }))
      .toBeVisible();
    await page.reload();
    await expect(pane).toBeVisible();
    await expect(discovered).toHaveAttribute("aria-selected", "true");
  } finally {
    await state.release(gate);
  }
  await expect(discovered.locator(".otk-status-light")).toHaveAttribute(
    "data-state",
    "finished",
  );
});

test(
  "sessions.discovered-shows-known-roots-before-directory-page",
  { tag },
  async ({
    isolatedState: state,
    page,
  }) => {
    const resident = await seed(state, "Assigned root");
    await state.product("tasks.create", {
      directory: state.directory,
      name: "Assigned task",
      sessions: [resident.id],
    });
    const first = await seed(state, "First discovered root");
    const second = await seed(state, "Second discovered root");
    const frames = await wire(page);
    frames.hold((_frame, request) => request?.method === "sessions.list");
    try {
      await openSession(state, page, resident.id, {
        leftCollapsed: true,
        rightCollapsed: true,
      });
      await expect(tab(page)).toContainText(/Discovered\s*2/);
      await tab(page).click();
      await expect.poll(() => frames.held.length).toBeGreaterThan(0);
      const list = page.getByRole("navigation", {
        name: "Discovered sessions",
      });
      await expect(list).toHaveAttribute("aria-busy", "true");
      // Issue 2.191 / AXIOM 4: a list has no session usage readout.
      await expect(page.locator(".otk-breadcrumb-row .otk-context-meter"))
        .toHaveCount(0);
      await expect(list.locator(`[data-session="${first.id}"]`)).toBeVisible();
      await expect(list.locator(`[data-session="${second.id}"]`)).toBeVisible();
      await expect(list.locator(`[data-session="${resident.id}"]`)).toHaveCount(
        0,
      );
    } finally {
      frames.release();
    }
  },
);

test("sessions.discovered-count-overflow-page-and-history", { tag }, async ({
  isolatedState: state,
  page,
}) => {
  const resident = await seed(state, "Existing work");
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Existing task",
    sessions: [resident.id],
  });
  await openSession(state, page, resident.id);
  await expect(taskTab(page, task.id)).toHaveAttribute("aria-selected", "true");
  await expect(tab(page)).toHaveCount(0);
  const external = await seed(state, "Terminal investigation");
  await expect(tab(page)).toBeVisible();
  await expect(tab(page)).toContainText(/Discovered\s*1/);
  const assertSameTabLayout = async () => {
    const read = (node: Element) => {
      const content = getComputedStyle(
        node.querySelector(".otk-selection-content")!,
      );
      const label = getComputedStyle(node.querySelector(".otk-tab-title")!);
      return {
        start: content.paddingInlineStart,
        end: content.paddingInlineEnd,
        whiteSpace: label.whiteSpace,
      };
    };
    const expected = await taskTab(page, task.id).evaluate(read);
    expect(expected.whiteSpace).toBe("nowrap");
    expect(await tab(page).evaluate(read)).toEqual(expected);
    const layout = await tab(page).evaluate((node) => {
      const tab = node.getBoundingClientRect();
      const content = node.querySelector(".otk-selection-content")!;
      const css = getComputedStyle(content);
      const lamp = content.firstElementChild!.getBoundingClientRect();
      const text = content.querySelector(".otk-tab-title")!
        .getBoundingClientRect();
      const count = content.querySelector(".otk-chrome-meta")!
        .getBoundingClientRect();
      return {
        start: lamp.left - tab.left,
        end: tab.right - count.right,
        minStart: parseFloat(css.paddingInlineStart),
        minEnd: parseFloat(css.paddingInlineEnd),
        centerDelta: Math.abs(
          (text.top + text.bottom - count.top - count.bottom) / 2,
        ),
        countGap: count.left - text.right,
      };
    });
    expect(layout.start).toBeGreaterThanOrEqual(layout.minStart - 1);
    expect(layout.end).toBeGreaterThanOrEqual(layout.minEnd - 1);
    expect(layout.centerDelta).toBeLessThanOrEqual(1);
    expect(layout.countGap).toBeGreaterThan(0);
  };
  await assertSameTabLayout();
  await tab(page).hover();
  await assertSameTabLayout();
  await tab(page).focus();
  await assertSameTabLayout();
  for (let i = 0; i < 12; i++) {
    await state.product("tasks.create", {
      directory: state.directory,
      name: `Additional task number ${i + 1}`,
      sessions: [],
    });
  }
  await state.product("layout.patch", {
    leftCollapsed: true,
    rightCollapsed: true,
  });
  await page.setViewportSize({ width: 520, height: 850 });
  await expect(page.locator(".otk-tab[data-kind=task]")).toHaveCount(13);
  const lane = taskTabList(page).locator(".otk-task-list");
  await expect(lane.getByRole("tab").last()).toHaveAttribute(
    "data-tab",
    "discovered",
  );
  await taskTab(
    page,
    (await state.product("tasks.list", { directory: state.directory })).find((
      { name },
    ) => name === "Additional task number 12")!.id,
  ).click();
  await tab(page).click();
  await visibleOnScreen(tab(page));
  await assertSameTabLayout();
  const pageTitle = page.locator(".otk-discovered-crumb");
  await expect(pageTitle).toBeVisible();
  const main = page.locator(".otk-discovered-page");
  await main.getByRole("searchbox").fill("unrelated title");
  await expect(main.getByText("Terminal investigation")).toHaveCount(0);
  await main.getByRole("searchbox").fill("investigation");
  await main.getByText("Terminal investigation").click();
  await expect(tab(page)).toHaveAttribute("aria-selected", "true");
  await expect(crumb(page, external.id)).toHaveAttribute(
    "aria-current",
    "page",
  );
  await pageTitle.click();
  await expect(main).toBeVisible();
  await page.goBack();
  await expect(crumb(page, external.id)).toBeVisible();
  await page.goForward();
  await expect(main).toBeVisible();
  await page.reload();
  await expect(main).toBeVisible();
  await visibleOnScreen(tab(page));
});

test(
  "sessions.discovered-row-add-retains-page-until-empty",
  { tag },
  async ({ isolatedState: state, page }) => {
    const resident = await seed(state, "Existing work");
    const first = await seed(state, "First terminal session");
    const last = await seed(state, "Last terminal session");
    const task = await state.product("tasks.create", {
      directory: state.directory,
      name: "Destination task",
      sessions: [resident.id],
    });
    await page.addInitScript(() => {
      const violations: string[] = [];
      Reflect.set(globalThis, "retiredDiscoveredUI", violations);
      const retired =
        '[data-kind="phantom"], [data-preview="true"], [aria-label="Not in a task"]';
      new MutationObserver((mutations) => {
        for (const change of mutations) {
          for (
            const node of [change.target, ...Array.from(change.addedNodes)]
          ) {
            if (
              node instanceof Element &&
              (node.matches(retired) || node.querySelector(retired))
            ) {
              violations.push(node.outerHTML.slice(0, 300));
            }
          }
        }
      }).observe(document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-kind", "data-preview", "aria-label"],
      });
    });
    await openSession(state, page, resident.id);
    await tab(page).click();
    const found = page.locator(".otk-discovered-page");
    const addRow = async (id: string) => {
      const row = found.locator(`[data-session=${JSON.stringify(id)}]`);
      await row.hover();
      await row.getByRole("button", { name: "Add to task", exact: true })
        .click();
      await choose(page, task.name);
      await expect(row).toHaveCount(0);
    };
    await addRow(first.id);
    await expect(found).toBeVisible();
    await expect(tab(page)).toHaveAttribute("aria-selected", "true");
    await expect(tab(page)).toContainText(/Discovered\s*1/);
    await addRow(last.id);
    await expect(tab(page)).toHaveCount(0);
    await expect(taskTab(page, task.id)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(crumb(page, last.id)).toHaveAttribute("aria-current", "page");
    expect(
      await page.evaluate(() => Reflect.get(globalThis, "retiredDiscoveredUI")),
    ).toEqual([]);
  },
);

test("sessions.discovered-add-and-move-subtree", { tag }, async ({
  isolatedState: state,
  page,
}) => {
  const resident = await seed(state, "Existing work");
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Destination task",
    sessions: [resident.id],
  });
  const external = await seed(state, "Terminal investigation");
  const helper = await seed(state, "Investigation helper", external.nativeID);
  const alternate = await state.product("tasks.create", {
    directory: state.directory,
    name: "Alternate task",
    sessions: [],
  });
  await openSession(state, page, external.id);
  await addCurrentSessionToTask(page).click();
  await choose(page, "Destination task");
  await expect(taskTab(page, task.id)).toHaveAttribute("aria-selected", "true");
  await expect(crumb(page, external.id)).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByText("Added to Destination task", { exact: true }))
    .toHaveCount(0);
  await expect(tab(page)).toHaveCount(0);
  await expect(row(page, helper.id)).toBeVisible();
  await rightClick(page, row(page, helper.id));
  await expect(
    page.getByRole("menuitem", { name: "Move to task...", exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await rightClick(page, crumb(page, external.id));
  await pick(page, "Move to task...");
  await choose(page, alternate.name);
  await expect(taskTab(page, alternate.id)).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(crumb(page, external.id)).toHaveAttribute(
    "aria-current",
    "page",
  );
  await rightClick(page, row(page, external.id));
  await expect(page.getByRole("menuitem", { name: "Remove from task" }))
    .toHaveCount(0);
  await pick(page, "Move to task...");
  await expect(page.getByRole("button", { name: "New task...", exact: true }))
    .toBeVisible();
  await expect(page.getByRole("option", { name: "Alternate task" }))
    .toHaveCount(0);
  await choose(page, "Discovered");
  await expect(tab(page)).toHaveAttribute("aria-selected", "true");
  await expect(tab(page)).toContainText(/Discovered\s*1/);
  const group = page.locator('.otk-right-panel [aria-label="Discovered"]');
  await expect(group.locator(`[data-session=${JSON.stringify(external.id)}]`))
    .toBeVisible();
  await expect(group.locator(`[data-session=${JSON.stringify(helper.id)}]`))
    .toBeVisible();
});

test("sessions.task-move-receipt-paints-with-streams-held", { tag }, async ({
  isolatedState: state,
  page,
}) => {
  const control = await seed(state, "Foreground");
  const root = await seed(state, "Move this root");
  const child = await seed(state, "Its helper", root.nativeID);
  await state.product("tasks.create", {
    directory: state.directory,
    name: "Foreground task",
    sessions: [control.id],
  });
  const source = await state.product("tasks.create", {
    directory: state.directory,
    name: "Source task",
    sessions: [root.id],
  });
  const frames = await wire(page);
  await openSession(state, page, control.id);
  await expect(row(page, root.id)).toBeVisible();
  await expect(tab(page)).toHaveCount(0);
  await rightClick(page, row(page, root.id));
  await pick(page, "Move to task...");
  frames.hold((frame, request) =>
    frame.t.startsWith("inbox.") || frame.t.startsWith("index.") ||
    frame.t === "sessions.changed" || frame.t === "request.result" &&
      (request?.method === "sessions.list" ||
        request?.method === "tasks.moveSession")
  );
  try {
    await choose(page, "Discovered");
    await expect(row(page, root.id)).toHaveAttribute("aria-busy", "true");
    await expect.poll(() =>
      frames.held.some(({ request }) => request?.method === "tasks.moveSession")
    ).toBe(true);
    const receiptAt = frames.held.findIndex(({ request }) =>
      request?.method === "tasks.moveSession"
    );
    frames.held.splice(receiptAt, 1)[0].deliver();
    const result = () => {
      const key = frames.sent.find(({ frame }) =>
        frame.method === "tasks.moveSession"
      )?.frame.ref?.key;
      return key &&
        frames.received.find((frame) =>
          frame.t === "request.result" && frame.ref?.key === key
        );
    };
    await expect.poll(() => !!result()).toBe(true);
    const outcome = (result() as Extract<
      import("@otk/protocol").RequestEvent,
      { t: "request.result" }
    >).outcome;
    expect(outcome?.ok).toBe(true);
    if (outcome?.ok) {
      expect(outcome.result).toBeNull();
      expect(outcome.taskProjection?.inbox.tasks).toEqual([
        expect.objectContaining({ id: source.id, sessions: [] }),
      ]);
      expect(outcome.taskProjection?.index.families.map(({ id }) => id))
        .toEqual(
          expect.arrayContaining([root.id, child.id]),
        );
      expect(
        outcome.taskProjection?.inbox.entities.some(({ value }) =>
          value?.discovered?.roster?.some((entry) => entry.id === root.id)
        ),
      ).toBe(true);
    }
    await expect(tab(page)).toContainText(/Discovered\s*1/);
    expect(frames.held.some(({ frame }) => frame.t === "inbox.patch")).toBe(
      true,
    );
  } finally {
    frames.release();
  }
});

for (const assigned of [false, true]) {
  test(`sessions.discovered-new-task-from-${assigned ? "move" : "add"}`, {
    tag,
  }, async ({ isolatedState: state, page }) => {
    const external = await seed(state, "Terminal investigation");
    if (assigned) {
      await state.product("tasks.create", {
        directory: state.directory,
        name: "Original task",
        sessions: [external.id],
      });
    }
    await openSession(state, page, external.id);
    await rightClick(page, row(page, external.id));
    await pick(page, assigned ? "Move to task..." : "Add to task...");
    await page.getByRole("combobox", { name: "Find a task" }).fill(
      "no matching tasks",
    );
    await choose(page, "New task...");
    const editor = page.locator(".otk-tab input");
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue("Terminal investigation");
    await editor.press("Escape");
    await expect(page.getByRole("tab", { name: /Terminal investigation/ }))
      .toHaveAttribute("aria-selected", "true");
    await expect(crumb(page, external.id)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(tab(page)).toHaveCount(0);
  });
}

test(
  "sessions.discovered-helper-lamp-rollup-preserves-foreground",
  { tag },
  async ({
    isolatedState: state,
    page,
  }) => {
    const control = await seed(state, "Existing work");
    await state.product("tasks.create", {
      directory: state.directory,
      name: "Existing task",
      sessions: [control.id],
    });
    const external = await seed(state, "Terminal investigation");
    const helper = await seed(state, "Investigation helper", external.nativeID);
    await openSession(state, page, control.id);
    const lamp = tab(page).locator(".otk-status-light");
    await expect(lamp).toHaveAttribute("data-state", "none");
    const { gate } = await state.queue(["Investigation complete."], "held");
    try {
      await state.product("session.prompt", {
        sessionID: helper.id,
        mode: "normal",
        parts: [{ kind: "text", text: "Investigate the reconnect." }],
      });
      await expect(lamp).toHaveAttribute("data-state", "working");
      await expect(tab(page)).toContainText(/Discovered\s*1/);
    } finally {
      await state.release(gate);
    }
    await expect(lamp).toHaveAttribute("data-state", "finished");
    await expect(crumb(page, control.id)).toHaveAttribute(
      "aria-current",
      "page",
    );
  },
);
