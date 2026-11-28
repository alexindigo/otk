// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect } from "../fixtures/evidence.ts";

export async function noticeGeometry(page: Page, selectors: string[]) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return await page.evaluate(async (selectors) => {
    await new Promise<void>((done) => requestAnimationFrame(() => done()));
    return selectors.map((selector) => {
      const node = document.querySelector(selector);
      if (!node) throw new Error(`Missing geometry neighbour: ${selector}`);
      const { x, y, width, height } = node.getBoundingClientRect();
      return { selector, rect: { x, y, width, height } };
    });
  }, selectors);
}

export async function expectNoticeGeometry(
  page: Page,
  before: Awaited<ReturnType<typeof noticeGeometry>>,
) {
  const after = await noticeGeometry(
    page,
    before.map(({ selector }) => selector),
  );
  for (let i = 0; i < before.length; i++) {
    const { selector, rect } = before[i];
    for (const axis of ["x", "y", "width", "height"] as const) {
      expect(Math.abs(rect[axis] - after[i].rect[axis]), `${selector} ${axis}`)
        .toBeLessThanOrEqual(0.5);
    }
  }
}
