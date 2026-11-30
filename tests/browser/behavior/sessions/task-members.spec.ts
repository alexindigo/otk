// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "@playwright/test";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  newSessionInTask,
  seedSessionTask,
  taskCrumb,
} from "../../pages/crumbs.ts";
import { seed } from "../../pages/attention.ts";

test.use({ profile: "sessions-tasks" });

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
    await expect.poll(async () => (await members()).length).toBe(3);
    await expect(taskCrumb(page, (await members())[2])).toHaveAttribute(
      "aria-current",
      "page",
    );
    await page.getByRole("button", { name: "Search commands", exact: true })
      .click();
    await page.locator("input[name=command-search]").fill("New session");
    await page.locator('[data-command="session.new"]').click();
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
      ).map(({ frame }) => [frame.method, frame.params]),
    ).toEqual([
      ["tasks.createSession", { taskID: task.id }],
      ["tasks.createSession", { taskID: task.id }],
      ["tasks.createSession", { taskID: task.id }],
    ]);
  },
);
