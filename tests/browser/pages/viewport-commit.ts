// SPDX-License-Identifier: LGPL-3.0-only
import { expect, type Page } from "@playwright/test";

interface Commit {
  actual: number;
  extent: number;
  committed: number;
  end: number;
}
function assertViewportCommit(value: Commit) {
  expect(Math.abs(value.actual - value.committed)).toBeLessThan(1);
  expect(Math.abs(value.extent - value.end)).toBeLessThan(1);
}
export function assertViewportEnd(value: Commit) {
  assertViewportCommit(value);
  expect(Math.abs(value.committed - value.end)).toBeLessThan(1);
}

async function waitForCommit(page: Page, assert: (value: Commit) => void) {
  let value!: Commit;
  await expect.poll(async () => {
    value = await page.locator(".otk-messages").evaluate((pane) => {
      const owner = document.querySelector(
        `[role="scrollbar"][aria-controls="${
          CSS.escape(pane.id)
        }"][aria-orientation="vertical"]`,
      )!;
      return {
        actual: pane.scrollTop,
        extent: pane.scrollHeight - pane.clientHeight,
        committed: Number(owner.getAttribute("aria-valuenow")),
        end: Number(owner.getAttribute("aria-valuemax")),
      };
    });
    try {
      assert(value);
      return true;
    } catch {
      return false;
    }
  }).toBe(true);
  return value;
}

/** Native scrollend can precede the position owner's settled snapshot. */
export function expectViewportCommit(page: Page, previous?: number) {
  return waitForCommit(page, (value) => {
    assertViewportCommit(value);
    if (previous !== undefined) expect(value.committed).not.toBe(previous);
  });
}

/** WP1/WP8: the position owner's published extents, not a footer's box, define end. */
export async function expectViewportEnd(page: Page) {
  await waitForCommit(page, assertViewportEnd);
}
