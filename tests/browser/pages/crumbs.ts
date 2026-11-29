// SPDX-License-Identifier: LGPL-3.0-only
import { expect, type Page } from "@playwright/test";
import type { TestState } from "../fixtures/test-state.ts";
import { sessionStatus } from "./transcript.ts";

export const taskCrumb = (page: Page, id: string) =>
  page.locator(`[data-crumb=${JSON.stringify(id)}]`);

export const addCurrentSessionToTask = (page: Page) =>
  page.locator('[data-trail-kind="discovered"]').getByRole("button", {
    name: "Add to task",
    exact: true,
  });

export async function expectCurrentSessionStatus(
  page: Page,
  id: string,
  status: "busy" | "idle",
) {
  // The crumb proves identity; neither a task nor Discovered's rollup proves
  // that this particular session has settled.
  await expect(taskCrumb(page, id)).toHaveAttribute("aria-current", "page");
  await sessionStatus(page, id, status);
}

export const newSessionAction = (page: Page, scope: "task" | "project") =>
  page.getByRole("button", {
    name: `New session in this ${scope}`,
    exact: true,
  });

export const newSessionInTask = (page: Page) => newSessionAction(page, "task");

/** Set up an assigned root for tests of the task crumb's new-session action. */
export const seedSessionTask = (state: TestState, id: string, name: string) =>
  state.product("tasks.create", {
    directory: state.directory,
    name,
    sessions: [id],
  });

export const subagents = (page: Page) =>
  page.getByRole("button", { name: /^Subagents:/ });

export const subagentRows = (page: Page) =>
  page.locator(".otk-subagents .otk-subagent-row[data-subagent]");

export const subagent = (page: Page, id: string) =>
  subagentRows(page).and(page.locator(`[data-subagent=${JSON.stringify(id)}]`));

// D62: test the entity lamp in the navigation cell, not the agent identity
// pill's own projection or one of the aggregate lamps in the menu trigger.
export const subagentLamp = (page: Page, id: string) =>
  subagent(page, id).locator(".otk-subagent-name .otk-status-light");

export async function openBlockedSubagents(page: Page) {
  // The permission takeover covers the input rail. Dismiss only its surface;
  // the still-pending native request must keep the helper's blocked lamp.
  await page.locator(".otk-permission-dock").getByRole("button", {
    name: "Dismiss locally",
    exact: true,
  }).click();
  await subagents(page).click();
}

export async function restorePermissionDock(page: Page) {
  const reopen = page.getByRole("button", {
    name: "Pending permission: reopen",
    exact: true,
  });
  const dock = page.locator(".otk-permission-dock");
  await expect(dock.or(reopen)).toBeVisible();
  if (await reopen.isVisible()) await reopen.click();
  await expect(dock).toBeVisible();
}

export function assertCrumbCoverage(
  ancestry: readonly string[],
  shown: string[],
  inventory: string[],
  helpers: readonly string[] = [],
) {
  // D67: no ancestor may disappear into D66's independently owned inventory.
  expect(shown).toEqual(ancestry);
  expect(inventory).toEqual(helpers);
}
