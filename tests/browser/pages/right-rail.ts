// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect } from "../fixtures/evidence.ts";

export async function expectCollapsedRightRail(page: Page) {
  const tabs = await page.locator(".otk-right-rail [data-panel-view]")
    .evaluateAll((elements) =>
      elements.map((element) => {
        const { x, y, bottom } = element.getBoundingClientRect();
        return { id: element.getAttribute("data-panel-view"), x, y, bottom };
      })
    );
  // D74 / WL4 and 2.202 (Images): assert the shipped order independently of
  // the product registry, once for both the merge gate and the theme sweep.
  expect(tabs.map((tab) => tab.id)).toEqual([
    "sessions",
    "timeline",
    "work",
    "images",
    "external-view",
  ]);
  expect(tabs[0].y).toBeGreaterThanOrEqual(52);
  for (const [index, tab] of tabs.slice(1).entries()) {
    expect(tab.y).toBeGreaterThanOrEqual(tabs[index].bottom);
    expect(Math.abs(tab.x - tabs[index].x)).toBeLessThan(.5);
  }
}
