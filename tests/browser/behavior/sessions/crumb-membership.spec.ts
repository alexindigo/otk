// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";
import {
  crumbRow,
  subagent,
  subagents,
  taskCrumb,
} from "../../pages/crumbs.ts";
import { activity, sessionContext } from "../../pages/sessions.ts";

test.use({ profile: "contract-sessions-tabs" });
test(
  "sessions.crumb-navigation-preserves-membership-across-tasks-and-refresh",
  {
    tag: ["@sessions", "@contracts", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    const root = "tstv1-otk", child = "tstv1-helper";
    const parentTask = await state.product("tasks.create", {
      directory: state.directory,
      name: "Parent task",
      sessions: [root],
    });
    // D104: keep the root link available without assigning the helper.
    await state.product("sessions.opened", { sessionID: root, opened: true });
    await activity(state, child, "hold");
    const frames = await wire(page);
    await state.product("layout.patch", {
      rightCollapsed: false,
      rightView: "sessions",
    });
    await page.goto(`${state.url}/#/local/${root}/${child}`);
    // Inheritance selects the parent task without adding an explicit anchor.
    await expect(page.locator(`[data-tab="${child}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-tab="${parentTask.id}"]`)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const membership = async () =>
      (await state.product("tasks.list", { directory: state.directory }))
        .map(({ id, sessions }) => ({ id, sessions })).sort((a, b) =>
          a.id.localeCompare(b.id)
        );
    const before = await membership();
    const start = frames.sent.length;
    await page.locator(`[data-crumb="${root}"]`).click();
    await expect(page).toHaveURL(new RegExp(`${root}$`));
    await expect(page.locator(`[data-tab="${parentTask.id}"]`)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // A foreign ancestor must not be selected into the task captured before routing.
    await expect(page.locator(".otk-project-tabs [role=alert]")).toHaveCount(0);
    expect(await membership()).toEqual(before);
    await expect(
      page.locator(
        `[role=group][aria-label="Parent task"] [data-session="${root}"]`,
      ),
    ).toBeVisible();
    await expect(
      page.locator(
        `[role=group][aria-label="Parent task"] [data-session="${child}"]`,
      ),
    ).toBeVisible();

    // Keep a genuine list replacement pending while repeated route intents arrive.
    frames.hold((_frame, request) => request?.method === "sessions.list");
    await state.product("tasks.rename", {
      id: parentTask.id,
      name: "Parent task refreshed",
    });
    await expect.poll(() => frames.held.length).toBeGreaterThan(0);
    const helper = taskCrumb(page, child);
    await expect(helper).toHaveCount(0);
    for (let n = 0; n < 3; n++) {
      await subagents(page).click();
      await subagent(page, child).locator(".otk-subagent-name").click();
      await expect(page.locator(`[data-crumb="${child}"]`)).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(page.locator(`[data-tab="${parentTask.id}"]`))
        .toHaveAttribute("aria-selected", "true");
      await page.locator(`[data-crumb="${root}"]`).click();
      // D101 retains the explicit Open after returning to the root.
      await expect(taskCrumb(page, root)).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(helper).toHaveCount(1);
      await expect(helper).toBeVisible();
      await expect.poll(() =>
        crumbRow(page).locator("[data-crumb]").evaluateAll((crumbs) =>
          crumbs.map((crumb) => crumb.getAttribute("data-crumb"))
        )
      ).toEqual([root, child]);
      await expect(page.locator(`[data-tab="${parentTask.id}"]`))
        .toHaveAttribute("aria-selected", "true");
      expect(await membership()).toEqual(before);
      await expect(
        page.locator(
          `[role=group][aria-label="Parent task refreshed"] [data-session="${child}"]`,
        ),
      ).toBeVisible();
    }
    frames.release();
    await expect(page.locator(".otk-project-tabs [role=alert]")).toHaveCount(0);
    expect(
      frames.sent.slice(start).filter(({ frame }) =>
        frame.method?.startsWith("tasks.") &&
        !["tasks.list", "tasks.destination", "tasks.select"].includes(
          frame.method,
        )
      ),
    ).toEqual([]);
    expect(await membership()).toEqual(before);

    // Closing a helper closes its view without changing membership.
    await page.locator(`[data-session="${child}"]`).click();
    await expect(page).toHaveURL(new RegExp(`${child}$`));
    await sessionContext(
      page,
      `[data-session="${child}"]`,
      "session.close",
    );
    await page.getByRole("dialog", { name: "Confirm action" })
      .getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${root}$`));
    await expect.poll(membership).toEqual(before);
    await page.reload();
    await page.locator(`[data-session="${child}"]`).click();
    await expect(page.locator(`[data-tab="${parentTask.id}"]`)).toHaveAttribute(
      "aria-selected",
      "true",
    );
  },
);
