// SPDX-License-Identifier: LGPL-3.0-only
import { setTextSize } from "../../pages/text-size.ts";
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import { crumbContextMeter, crumbRow } from "../../pages/crumbs.ts";
import { prompt } from "../../pages/transcript.ts";

test("sessions.header-title-and-usage-fit-on-one-line", {
  tag: "@sessions",
}, async ({ state, page }) => {
  await setTextSize(state, page, "125");
  await state.product("layout.patch", {
    leftCollapsed: false,
    rightCollapsed: false,
    leftWidth: 298,
    rightWidth: 298,
  });
  const title = "Facade rollout and transitive dependency inventory";
  const session = await state.native<{ id: string }>("/session", "POST", {
    title,
  });
  await state.product("tasks.create", {
    directory: state.directory,
    name: "Execution",
    sessions: [session.id],
  });
  await openSession(state, page, session.id);
  // D74: the narrow panel covers the conversation until Back is pressed.
  await page.setViewportSize({ width: 900, height: 800 });
  await page.getByRole("button", { name: "Back to conversation" }).click();
  const header = crumbRow(page);
  const meter = crumbContextMeter(page);
  await expect(header).toBeVisible();
  // 2.191 (AXIOM 4): a fresh session has neither tokens nor visible cost.
  await expect(meter).toHaveCount(0);
  const withoutMeter = await header.boundingBox();
  expect(withoutMeter).not.toBeNull();
  await state.queue(["The dependencies are catalogued."]);
  await prompt(page, "Inventory the facade dependencies.");
  await expect(page.locator(".otk-messages")).toContainText(
    "The dependencies are catalogued.",
  );
  const label = header.locator(`[data-crumb="${session.id}"] .otk-trail-title`);
  await expect(meter).toHaveAttribute("data-tokens", /\d+/);
  expect(await header.boundingBox()).toEqual(withoutMeter);
  await expect(label).toBeVisible();
  expect(await label.evaluate((el) => getComputedStyle(el).textOverflow))
    .toBe("ellipsis");
  // Axiom 8, trail-first decision: usage cannot displace navigation. At this
  // width the long crumb needs the space, so the whole meter yields.
  await expect(meter).toBeHidden();
  const usage = page.locator(".otk-turn-usage").getByRole("button", {
    name: /^Turn usage: 1 model call/,
  });
  await expect(usage).toBeVisible();
  await usage.hover();
  const breakdown = page.getByRole("region", {
    name: "Model calls",
    exact: true,
  });
  await expect(breakdown).toBeVisible();
  await expect(breakdown.locator(".otk-usage-breakdown tbody tr")).toHaveCount(
    1,
  );
  await page.keyboard.press("Escape");
  await expect(breakdown).toBeHidden();

  const narrowLines = await header.evaluate(headerTextLines);
  expect(narrowLines.length).toBeGreaterThan(0);
  expect(narrowLines.filter(({ lines }) => lines !== 1)).toEqual([]);

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(meter).toBeVisible();
  const count = meter.locator(".otk-token-count");
  await expect(count).toHaveText(/^[\d,]+$/);
  await expect(count).toHaveAccessibleName(/^[\d,]+ tokens?$/);
  await expect(count.locator("svg")).toBeVisible();
  await expect(meter.locator(".otk-context-bar")).toBeVisible();
  await expect(meter.locator(".otk-usage-cost")).toBeVisible();
  const rects = await header.evaluate(headerTextLines);
  expect(rects.length).toBeGreaterThan(1);
  expect(rects.filter(({ lines }) => lines !== 1)).toEqual([]);
  expect(await meter.evaluate((el) => getComputedStyle(el).whiteSpace))
    .toBe("nowrap");
});

function headerTextLines(row: Element) {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  const rects = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (
      !node.textContent?.trim() ||
      node.parentElement?.closest("[aria-hidden=true]")
    ) continue;
    const range = document.createRange();
    range.selectNode(node);
    // Ellipsis can split a text range into clipped and visible fragments
    // on the same line. Count vertical line positions, not fragments.
    const lines = new Set(
      Array.from(range.getClientRects(), (box) => box.top),
    );
    if (lines.size) {
      rects.push({ text: node.textContent, lines: lines.size });
    }
  }
  return rects;
}
