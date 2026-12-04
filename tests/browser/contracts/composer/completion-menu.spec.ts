// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/composer.ts";
import type { Locator, Page } from "@playwright/test";
import type { TestState } from "../../fixtures/test-state.ts";

test.use({ profile: "composer-catalog" });

async function openLargeMenu(state: TestState, page: Page) {
  // The composer-catalog fixture already has candidate-0 through candidate-229.
  const files = Object.fromEntries(Array.from({ length: 90 }, (_, index) => [
    `catalog/nested/candidate-${230 + index}.txt`,
    `Candidate ${230 + index}\n`,
  ]));
  await state.controller.call("writeProjectFiles", {
    lease: state.lease.lease,
    files,
  });
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Project with 320 candidate files",
  });
  await openSession(state, page, session.id);
  await prompt(page).fill("@");
  return page.getByRole("listbox", { name: "Prompt completions" });
}

test("composer.completion-lists-ranked-files-beyond-ten", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const menu = await openLargeMenu(state, page);
  await expect.poll(() =>
    menu.getByRole("option", { name: /candidate-/ }).count()
  )
    .toBeGreaterThan(10);
  await prompt(page).fill("@candidate-319.txt");
  await expect(
    menu.getByRole("option", { name: "catalog/nested/candidate-319.txt" }),
  )
    .toBeVisible();
});

function fullyVisible(row: Locator) {
  return row.evaluate((node) => {
    const menu = node.closest('[role="listbox"]')!;
    const top = menu.getBoundingClientRect().top + menu.clientTop;
    const bounds = node.getBoundingClientRect();
    return bounds.top >= top && bounds.bottom <= top + menu.clientHeight;
  });
}

test("composer.completion-reveals-keyboard-selection-without-moving-focus", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const menu = await openLargeMenu(state, page);
  const rows = menu.getByRole("option");
  const input = prompt(page);
  await expect(rows.nth(29)).toBeAttached();
  // Start the rank traversal at a fresh @ after the file catalog arrives.
  // The cold-open selection can legitimately follow an agent down the list.
  await input.fill("");
  await expect(menu).toBeHidden();
  await input.fill("@");
  await expect(rows.first()).toHaveAttribute("aria-selected", "true");
  await expect(rows.nth(29)).toBeAttached();
  for (let index = 1; index <= 29; index++) {
    await input.press("ArrowDown");
    await expect(rows.nth(index)).toHaveAttribute("aria-selected", "true");
  }
  await expect.poll(() => fullyVisible(rows.nth(29))).toBe(true);
  await expect(input).toBeFocused();
  for (let index = 28; index >= 0; index--) {
    await input.press("ArrowUp");
    await expect(rows.nth(index)).toHaveAttribute("aria-selected", "true");
  }
  await input.press("ArrowUp");
  await expect(rows.last()).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => fullyVisible(rows.last())).toBe(true);
  await input.press("ArrowDown");
  await expect(rows.first()).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => fullyVisible(rows.first())).toBe(true);
  await expect(input).toBeFocused();
});

test("composer.completion-keeps-selection-when-a-held-catalog-arrives", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const transport = await wire(page);
  transport.hold((frame) =>
    frame.t === "catalog.chunk" && frame.kind === "files"
  );
  const menu = await openLargeMenu(state, page);
  const options = menu.getByRole("option");
  const input = prompt(page);
  await expect.poll(() =>
    transport.held.some(({ frame }) => frame.last === true)
  )
    .toBe(true);
  await expect(menu.getByRole("option", { name: /candidate-/ })).toHaveCount(0);
  await expect(
    page.locator(".otk-autocomplete").getByRole("status").filter({
      hasText: "Loading files",
    }),
  ).toBeVisible();
  await expect.poll(() => options.count()).toBeGreaterThan(1);
  const selected = await options.nth(1).textContent();
  await input.press("ArrowDown");
  const active = menu.getByRole("option", { selected: true });
  await expect(active).toHaveText(selected!);
  await page.screenshot({ path: info.outputPath("mention-loading.png") });
  transport.release();
  await expect.poll(() =>
    menu.getByRole("option", { name: /candidate-/ }).count()
  )
    .toBeGreaterThan(10);
  await expect(active).toHaveText(selected!);
  await expect.poll(() => fullyVisible(active)).toBe(true);
  await expect(input).toBeFocused();
});

test("composer.completion-retries-only-the-rejected-file-read", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  let rejected = false;
  const transport = await wire(page, (frame) => {
    if (
      !rejected && frame.method === "catalogs.demand" &&
      JSON.stringify(frame.params?.kinds) === '["files"]'
    ) {
      rejected = true;
      // Exercise the real RPC rejection while leaving the catalog watch live.
      return { ...frame, params: { ...frame.params, intent: "invalid" } };
    }
    return frame;
  });
  const menu = await openLargeMenu(state, page);
  const retry = page.locator(".otk-autocomplete").getByRole("button", {
    name: "Retry",
  });
  await expect(retry).toBeVisible();
  expect(rejected).toBe(true);
  await expect.poll(() => menu.getByRole("option").count()).toBeGreaterThan(0);
  await expect(menu.getByRole("option", { name: /candidate-/ })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("mention-failed-retry.png") });
  const before = transport.sent.length;
  await retry.click();
  await expect.poll(() =>
    menu.getByRole("option", { name: /candidate-/ }).count()
  )
    .toBeGreaterThan(10);
  await expect(retry).toHaveCount(0);
  expect(
    transport.sent.slice(before).filter(({ frame }) =>
      frame.method === "catalogs.demand" || frame.method === "catalogs.refresh"
    ).map(({ frame }) => ({
      method: frame.method,
      kinds: frame.params?.kinds,
    })),
  )
    .toEqual([{ method: "catalogs.demand", kinds: ["files"] }]);
});
