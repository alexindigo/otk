// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator, Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession } from "../../fixtures/wire.ts";
import { liveFailedHelper } from "../../pages/failed-helper.ts";

test.use({ profile: "attention-failed-helper" });

async function failedRow(state: TestState, page: Page) {
  const { parent, child } = await liveFailedHelper(state);
  const nativeID = child.replace(/^opcv[12]-/, "");
  const { title } = await state.native<{ title: string }>(
    `/session/${nativeID}`,
  );
  await state.product("prefs.set", { key: "expandDelegation", value: true });
  // Only resize the conversation, not an unrelated responsive Sessions sheet.
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSession(state, page, parent.id, {
    rightCollapsed: true,
    leftCollapsed: true,
  });
  const row = page.locator(".otk-native-record.is-error").filter({
    hasText: "Scripted helper failure",
  });
  await expect(row).toHaveCount(1);
  const anchor = row.getByRole("button", { name: /^Open (task|helper) / });
  await expect(anchor).toBeVisible();
  return { child, title, row, anchor };
}

async function preview(page: Page, anchor: Locator) {
  const id = await anchor.getAttribute("aria-describedby");
  expect(id).toBeTruthy();
  const card = page.locator(`[id=${JSON.stringify(id)}]:popover-open`);
  await anchor.hover();
  await expect(card).toBeVisible();
  return card;
}

test("attention.failed-helper-preview-identifies-and-opens-session", {
  tag: ["@attention", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const { child, title, row, anchor } = await failedRow(state, page);
  const card = await preview(page, anchor);
  await expect(anchor).toHaveText("Open helper");
  await expect(anchor).toHaveAccessibleName(`Open helper session: ${title}`);
  await expect(row).not.toContainText("Open the helper to retry it.");
  await expect(card).toContainText("Opens the helper's session");
  await expect(card.locator("dt", { hasText: /^Agent$/ }).locator("+ dd"))
    .toHaveText(child.startsWith("opcv2-") ? "explore" : "general");
  const session = card.locator("dt", { hasText: /^Session$/ }).locator("+ dd");
  await expect(session.getByRole("link", { name: title, exact: true }))
    .toHaveAttribute("href", new RegExp(`${child}$`));
  await expect(card).not.toContainText(child);
  await expect(card.locator("dt", { hasText: /^Session now$/ }).locator("+ dd"))
    .toHaveText("Failed");
  await anchor.click();
  await card.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${child}$`));
  await expect(page.getByRole("region", { name: "Transcript", exact: true }))
    .toHaveAttribute("aria-busy", "false");
});

async function geometry(card: Locator, anchor: Locator) {
  const origin = await anchor.elementHandle();
  try {
    return await card.evaluate((panel, button) => {
      const snapshot = () => ({
        anchor: button!.getBoundingClientRect().toJSON(),
        card: panel.getBoundingClientRect().toJSON(),
        width: innerWidth,
        height: innerHeight,
        open: panel.matches(":popover-open"),
      });
      return new Promise<ReturnType<typeof snapshot>[]>((done) => {
        const frames: ReturnType<typeof snapshot>[] = [];
        const read = () => {
          frames.push(snapshot());
          if (frames.length === 12) done(frames);
          else requestAnimationFrame(read);
        };
        requestAnimationFrame(read);
      });
    }, origin);
  } finally {
    await origin?.dispose();
  }
}

test("attention.failed-helper-preview-stays-beside-anchor", {
  tag: ["@attention", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const { anchor, row } = await failedRow(state, page);
  for (const width of [1280, 600]) {
    await page.setViewportSize({ width, height: 900 });
    const card = await preview(page, anchor);
    const frames = await geometry(card, anchor);
    await expect(anchor).toBeInViewport();
    await info.attach(`anchor-geometry-${width}`, {
      body: JSON.stringify(frames, null, 2),
      contentType: "application/json",
    });
    await info.attach(`helper-preview-${width}`, {
      body: await page.screenshot({ animations: "disabled" }),
      contentType: "image/png",
    });
    const first = frames[0];
    for (const frame of frames) {
      expect(frame.open).toBe(true);
      expect(frame.card).toEqual(first.card);
    }
    const { anchor: a, card: c } = first;
    expect(c.left).toBeGreaterThanOrEqual(0);
    expect(c.top).toBeGreaterThanOrEqual(0);
    expect(c.right).toBeLessThanOrEqual(first.width);
    expect(c.bottom).toBeLessThanOrEqual(first.height);
    expect(c.left).toBeLessThan(a.right);
    expect(c.right).toBeGreaterThan(a.left);
    const blockGap = Math.max(a.top - c.bottom, c.top - a.bottom);
    expect(c.top).toBeGreaterThanOrEqual(a.bottom);
    expect(blockGap).toBeGreaterThanOrEqual(0);
    expect(blockGap).toBeLessThanOrEqual(20);
    await page.keyboard.press("Escape");
    await expect(card).toBeHidden();
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  const card = await preview(page, anchor);
  for (
    const [name, theme] of [
      ["dark", "otk-dark"],
      ["linen", "otk-light"],
      ["stone", "otk-light-stone"],
    ]
  ) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await expect(card).toBeVisible();
    await info.attach(`helper-preview-${name}`, {
      body: await page.screenshot({ animations: "disabled" }),
      contentType: "image/png",
    });
  }
  const details = row.getByRole("button", { name: "Details", exact: true });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  const [panel, disclosure, button] = await Promise.all([
    card.boundingBox(),
    details.boundingBox(),
    anchor.boundingBox(),
  ]);
  expect(panel && disclosure && button).toBeTruthy();
  const left = Math.max(panel!.x, disclosure!.x);
  const right = Math.min(
    panel!.x + panel!.width,
    disclosure!.x + disclosure!.width,
  );
  const top = Math.max(panel!.y, disclosure!.y);
  const bottom = Math.min(
    panel!.y + panel!.height,
    disclosure!.y + disclosure!.height,
  );
  expect(right).toBeGreaterThan(left);
  expect(bottom).toBeGreaterThan(top);
  const y = (top + bottom) / 2;
  const x = (left + right) / 2;
  await page.mouse.move(button!.x + button!.width / 2, y, { steps: 8 });
  await expect(card).toBeVisible();
  await page.mouse.click(x, y);
  await expect(card).toBeVisible();
  await expect(details).toHaveAttribute("aria-expanded", "false");
  // The disclosure spans the row. Its label can be under the preview too;
  // first head for the part of the same real control that is still exposed.
  expect(disclosure!.x).toBeLessThan(panel!.x);
  const exposed = (disclosure!.x + panel!.x) / 2;
  await page.mouse.move(exposed, y);
  await expect(card).toBeHidden();
  await page.mouse.click(x, y);
  await expect(details).toHaveAttribute("aria-expanded", "true");

  await anchor.focus();
  await expect(card).toBeVisible();
  await details.focus();
  await expect(card).toBeHidden();
});
