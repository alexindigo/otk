// SPDX-License-Identifier: LGPL-3.0-only
import { newSessionInTask } from "../../pages/crumbs.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";
import { pick, rightClick } from "../../pages/menus.ts";

test.use({ profile: "sessions-tasks" });
const tag = ["@sessions", "@contracts", "@isolated"];
const selector = (id: string) => `[data-tab=${JSON.stringify(id)}]`;

test("sessions.task-close-receipt-paints-with-streams-held", { tag }, async ({
  isolatedState: state,
  page,
}) => {
  const root = await seed(state, "Background root");
  const other = await seed(state, "Foreground root");
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Background task",
    sessions: [root.id],
  });
  await state.product("tasks.create", {
    directory: state.directory,
    name: "Foreground task",
    sessions: [other.id],
  });
  const frames = await wire(page);
  await openSession(state, page, other.id);
  const tab = page.locator(selector(task.id));
  await expect(tab).toBeVisible();
  await rightClick(page, tab);
  frames.hold((frame) =>
    frame.t.startsWith("inbox.") || frame.t.startsWith("index.")
  );
  try {
    await pick(page, "Close task");
    await expect(tab).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${other.id}$`));
    expect(frames.held.some(({ frame }) => frame.t === "inbox.patch")).toBe(
      true,
    );
  } finally {
    frames.release();
  }
});

for (const active of [true, false]) {
  test(`sessions.task-close-reopen-${active ? "foreground" : "background"}`, {
    tag,
  }, async ({ isolatedState: state, page }) => {
    const root = await seed(state, "Terminal session");
    const child = await state.product("session.create", {
      directory: state.directory,
      title: "Child session",
      parentID: root.id,
    });
    const member = await state.product("session.create", {
      directory: state.directory,
      title: "Grandchild session",
      parentID: child.id,
    });
    const other = await seed(state, "Control session");
    const add = (name: string, sessionID: string) =>
      state.product("tasks.create", {
        name,
        directory: state.directory,
        sessions: [sessionID],
      });
    const task = await add("Terminal task", root.id);
    const control = await add("Control task", other.id);
    const tab = (id: string) => page.locator(selector(id));
    const selected = active ? task : control;
    await openSession(state, page, active ? root.id : other.id);
    await expect(tab(selected.id)).toHaveAttribute("aria-selected", "true");
    await expect(tab(task.id)).toBeVisible();
    await expect(tab(member.id)).toHaveCount(0);
    const forbiddenTabs = [root.id, child.id, member.id].map(selector).join(
      ",",
    );
    const flashes: string[] = [];
    await page.exposeFunction(
      "recordWrongTaskTab",
      (id: string) => flashes.push(id),
    );
    const observe = (selectors: string) => {
      const report = (node: Element) => {
        if (!node.matches(selectors)) return;
        void (globalThis as unknown as {
          recordWrongTaskTab(id: string): Promise<unknown>;
        }).recordWrongTaskTab(node.getAttribute("data-tab")!);
      };
      new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (mutation.target instanceof Element) report(mutation.target);
          for (const child of Array.from(mutation.addedNodes)) {
            if (!(child instanceof Element)) continue;
            report(child);
            child.querySelectorAll(selectors).forEach(report);
          }
        }
      }).observe(document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-tab"],
      });
    };
    await page.evaluate(observe, forbiddenTabs);
    await page.addInitScript(observe, forbiddenTabs);
    if (active) {
      await promptBox(page).fill("Keep my draft");
      await page.locator(`[data-session="${member.id}"]`).click();
      await expect(page).toHaveURL(new RegExp(`${member.id}$`));
    }
    const initial = page.url();
    await rightClick(page, tab(task.id));
    await pick(page, "Close task");
    await expect(tab(task.id)).toHaveCount(0);
    await expect(tab(member.id)).toHaveCount(0);
    await expect.poll(async () =>
      (await state.product("tasks.list", { directory: state.directory }))
        .find((record) => record.id === task.id)?.sessions
    ).toEqual([root.id]);
    if (active) await expect(page).not.toHaveURL(initial);
    else await expect(page).toHaveURL(initial);
    await page.reload();
    await expect(tab(control.id)).toBeVisible();
    await expect(tab(task.id)).toHaveCount(0);
    await expect(tab(member.id)).toHaveCount(0);
    const { gate } = await state.queue(["Native reply after close"], "held");
    try {
      await state.product("session.prompt", {
        sessionID: member.id,
        mode: "normal",
        parts: [{ kind: "text", text: "Start new work after close" }],
      });
      await expect(tab(task.id).locator(".otk-status-light")).toHaveAttribute(
        "data-state",
        "working",
      );
      await expect(tab(member.id)).toHaveCount(0);
      if (!active) await expect(page).toHaveURL(initial);
      await tab(task.id).click();
      // D103: "I need to be able to close them, and open them." New work
      // resurfaces the task, but choosing its tab does not reopen the member.
      await expect(tab(task.id)).toHaveAttribute("aria-selected", "true");
      await expect(page).toHaveURL(/#project\//);
      await expect(newSessionInTask(page)).toBeVisible();
      await expect(page.locator(`[data-crumb="${member.id}"]`)).toHaveCount(0);
      await page.locator(`[data-session="${member.id}"]`).click();
      await expect(page.locator(`[data-crumb="${member.id}"]`)).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(
        page.getByText("Start new work after close", { exact: true }),
      )
        .toBeVisible();
      expect(flashes).toEqual([]);
    } finally {
      await state.release(gate);
    }
    await expect(page.getByText("Native reply after close", { exact: true }))
      .toBeVisible();
    if (active) {
      await expect(page.locator(`[data-crumb="${root.id}"]`)).toHaveCount(0);
      await page.locator(`[data-session="${root.id}"]`).click();
      await expectPrompt(promptBox(page), "Keep my draft");
    }
    await expect(tab(task.id)).toBeVisible();
  });
}

for (const action of ["first", "additional", "legacy-empty"]) {
  test(
    `sessions.task-close-reopen-new-task-${action}-session`,
    { tag },
    async ({
      isolatedState: state,
      page,
    }) => {
      const seedSession = await seed(state, "Starting session");
      await openSession(state, page, seedSession.id);
      const tabIDs = () =>
        page.locator(".otk-tab-open[data-tab]").evaluateAll((tabs) =>
          tabs.map((tab) => tab.getAttribute("data-tab"))
        );
      let before: Awaited<ReturnType<typeof tabIDs>> | undefined;
      if (action === "first") {
        await page.locator(".otk-task-new").click();
        await page.locator("input[name=taskName]").fill("Podman");
        await page.locator("dialog button[type=submit]").click();
        await expect(page.locator("dialog[open]")).toHaveCount(0);
        await expect(page.getByRole("tab", { name: "Podman" }))
          .toHaveAttribute("aria-selected", "true");
        await state.queue(["ok"]);
        await promptBox(page).fill("Materialize Podman task");
        await promptBox(page).press("Enter");
      } else {
        const task = await state.product("tasks.create", {
          name: "Podman",
          directory: state.directory,
          // A task saved by the prior release can still be empty after upgrade.
          sessions: action === "legacy-empty" ? [] : [seedSession.id],
        });
        await page.locator(selector(task.id)).click();
        await expect(page.locator(selector(task.id))).toHaveAttribute(
          "aria-selected",
          "true",
        );
        before = await tabIDs();
        await newSessionInTask(page).click();
        await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
        await state.queue(["ok"]);
        await promptBox(page).fill("Materialize session in Podman");
        await promptBox(page).press("Enter");
      }
      const record = async () =>
        (await state.product("tasks.list", { directory: state.directory }))
          .find((task) => task.name === "Podman");
      await expect.poll(async () => (await record())?.sessions.length)
        .toBe(action === "additional" ? 2 : 1);
      const task = (await record())!;
      const id = task.sessions.at(-1)!;
      expect(id).not.toBe(seedSession.id);
      await expect(page.locator(selector(task.id))).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(page.locator(`[data-crumb="${id}"]`)).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(page.locator(selector(id))).toHaveCount(0);
      if (before) expect(await tabIDs()).toEqual(before);
    },
  );
}

test(
  "sessions.task-close-reopen-select-current-membership",
  { tag },
  async ({ isolatedState: state, page }) => {
    const old = await seed(state, "Original session");
    const replacement = await seed(state, "Replacement session");
    const task = await state.product("tasks.create", {
      name: "Changing task",
      directory: state.directory,
      sessions: [old.id],
    });
    // D103: "I need to be able to close them, and open them." Both
    // candidates are open so this tests membership, not the Open filter.
    for (const { id: sessionID } of [old, replacement]) {
      await state.product("sessions.opened", { sessionID, opened: true });
    }
    const frames = await wire(page);
    await openSession(state, page, old.id);
    const tab = page.locator(selector(task.id));
    await expect(tab).toHaveAttribute("aria-selected", "true");
    frames.hold((frame) =>
      frame.t === "inbox.patch" || frame.t === "index.patch"
    );
    await state.product("tasks.sessions", {
      id: task.id,
      sessions: [replacement.id],
    });
    await expect.poll(() => frames.held.length).toBeGreaterThan(0);
    await tab.click();
    await expect(page).toHaveURL(new RegExp(`${replacement.id}$`));
    await expect(page.locator(selector(replacement.id))).toHaveCount(0);
    frames.release();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(`[data-crumb="${replacement.id}"]`))
      .toHaveAttribute("aria-current", "page");
    await expect(
      page.getByText("Changing session tabs failed", { exact: true }),
    ).toHaveCount(0);
  },
);

test("sessions.task-close-reopen-from-tree-and-history", { tag }, async ({
  isolatedState: state,
  page,
}) => {
  const root = await seed(state, "Owner root");
  const child = await state.product("session.create", {
    directory: state.directory,
    title: "Exact helper to reopen",
    parentID: root.id,
  });
  const task = await state.product("tasks.create", {
    name: "Owner tab",
    directory: state.directory,
    sessions: [root.id],
  });
  const other = await seed(state, "Foreground control");
  const ownTab = page.locator(selector(task.id));
  const exactHelper = async () => {
    await expect(ownTab).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(`[data-crumb="${child.id}"]`)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.locator(selector(root.id))).toHaveCount(0);
    await expect(page.locator(selector(child.id))).toHaveCount(0);
  };
  await openSession(state, page, root.id);
  await expect(ownTab).toHaveAttribute("aria-selected", "true");
  await rightClick(page, ownTab);
  await pick(page, "Close task");
  await expect(ownTab).toHaveCount(0);
  await page.locator(`[data-session="${child.id}"]`).click();
  await exactHelper();
  await page.locator(`[data-session="${other.id}"]`).click();
  await expect(page).toHaveURL(new RegExp(`${other.id}$`));
  await rightClick(page, ownTab);
  await pick(page, "Close task");
  await expect(ownTab).toHaveCount(0);
  await page.goBack();
  await exactHelper();
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`${other.id}$`));
  await expect(ownTab).toHaveAttribute("aria-selected", "false");
});
