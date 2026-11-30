// SPDX-License-Identifier: LGPL-3.0-only
import { expect, type Page } from "@playwright/test";
import type { TestState } from "../fixtures/test-state.ts";
import { cssLength } from "./css-length.ts";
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

// D94 places the icon-only action in this row. Its exact accessible name
// identifies the task intent published by T1 (S18).
export const newSessionInTask = (page: Page) =>
  crumbRow(page).getByRole("button", {
    name: "New session in this task",
    exact: true,
  });

export const crumbRow = (page: Page) => page.locator(".otk-breadcrumb-row");

export const crumbContextMeter = (page: Page) =>
  crumbRow(page).locator("output.otk-context-meter");

/** Verify the trail's control and overflow geometry; return the outer row. */
export async function assertCrumbGeometry(page: Page, current: string) {
  const row = crumbRow(page);
  const action = await newSessionInTask(page).elementHandle();
  const g = await row.evaluate((row, { action, current }) => {
    const r = row.getBoundingClientRect(),
      chips = Array.from(row.querySelectorAll<HTMLElement>("[data-crumb]"))
        .filter((el) =>
          el.getBoundingClientRect().width &&
          getComputedStyle(el).visibility !== "hidden"
        ),
      meter = row.querySelector("output.otk-context-meter")
        ?.getBoundingClientRect(),
      lane = row.querySelector(".otk-overflow-items")!,
      items = lane.getBoundingClientRect();
    return {
      row: { x: r.x, y: r.y, width: r.width, height: r.height },
      controlsHeight: items.height,
      paged: lane.closest(".otk-overflow-row")!.classList.contains("is-paged"),
      trackBelowControls: r.bottom - items.bottom,
      centres: chips.map((el) => {
        const box = el.getBoundingClientRect();
        return box.y + box.height / 2;
      }),
      selected: chips.some((el) => el.dataset.crumb === current),
      menus: row.querySelectorAll(".otk-folded-crumbs").length,
      // The optional meter also yields at narrow widths. Check overlap
      // against the occupied boundary in both cases.
      trailingGap: (meter?.width ? meter.left : r.right) - items.right,
      leadingGap: items.left - action.getBoundingClientRect().right,
      chipsFit: chips.every((el) => {
        const b = el.getBoundingClientRect(),
          label = el.querySelector(".otk-crumb-title")!,
          first = el.querySelector(".otk-trail-first")?.getBoundingClientRect(),
          range = document.createRange();
        range.selectNodeContents(label);
        // D67 retains every ancestor in its clipped scroll lane; each frame
        // keeps its whole first word.
        return (!first ||
          first.left >= b.left - 1 && first.right <= b.right + 1) &&
          range.getBoundingClientRect().height <=
            parseFloat(getComputedStyle(label).lineHeight) + 1;
      }),
    };
  }, { action, current });
  // D67's paged trail reserves a separate, in-flow horizontal scroll track.
  expect(g.controlsHeight).toBeLessThanOrEqual(32);
  if (g.paged) {
    const [track, gap] = await Promise.all([
      cssLength(row, "--space-2"),
      cssLength(row, "--space-1"),
    ]);
    expect(g.trackBelowControls).toBe(track + gap);
    expect(g.row.height).toBeLessThanOrEqual(32 + track + gap);
  } else {
    expect(g.row.height).toBeLessThanOrEqual(32);
  }
  expect(g.selected).toBe(true);
  expect(g.leadingGap).toBeGreaterThanOrEqual(-1);
  expect(g.trailingGap).toBeGreaterThanOrEqual(-1);
  expect(g.chipsFit).toBe(true);
  expect(Math.max(...g.centres) - Math.min(...g.centres)).toBeLessThanOrEqual(
    1,
  );
  expect(g.menus).toBe(0);
  return g.row;
}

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
