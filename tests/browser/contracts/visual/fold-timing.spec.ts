// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({
  profile: "contract-visual-styles",
  timezoneId: "America/Los_Angeles",
});

function foldGeometry(fold: Locator) {
  return fold.evaluate((element) =>
    [
      ".otk-turn-path-fold-steps",
      ".otk-turn-path-pin",
      ".otk-turn-path-fold-sign",
    ].map((selector) => {
      const rect = element.querySelector(selector)!.getBoundingClientRect();
      return [rect.x, rect.y, rect.width, rect.height];
    })
  );
}

test("visual.fold-hover-timing-preserves-footsteps-and-spine", {
  tag: ["@visual", "@isolated", "@messages"],
}, async ({ isolatedState: state, page }) => {
  await page.setViewportSize({ width: 1800, height: 1000 });
  await page.goto(`${state.url}/?scene=fold-timing`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const help = page.getByRole("tooltip");
  const fold = page.locator("#steps .otk-turn-path-fold-toggle");
  const pin = fold.locator(".otk-turn-path-pin");
  const time = pin.locator(".otk-turn-path-fold-hover-time");
  await expect(time).toHaveText("1:29 PM · 1m 44.1s");
  await expect(time).toHaveCSS("visibility", "hidden");
  const before = await foldGeometry(fold);
  for (const target of [pin, pin.locator(".otk-turn-path-fold-steps")]) {
    await target.hover();
    await expect(time).toHaveCSS("visibility", "visible");
    await expect(time).toHaveCSS("opacity", "1");
    expect(await foldGeometry(fold)).toEqual(before);
    await expect(help).toHaveText("4 steps - 1:29 PM · 1m 44.1s");
    const aligned = await time.evaluate((element) => {
      const timing = element.getBoundingClientRect();
      const steps = element.parentElement!
        .querySelector(".otk-turn-path-fold-steps")!.getBoundingClientRect();
      return timing.right < steps.left &&
        Math.abs(timing.y + timing.height / 2 - steps.y - steps.height / 2) <
          0.5;
    });
    expect(aligned).toBe(true);
    await page.mouse.move(1700, 900);
    await expect(time).toHaveCSS("visibility", "hidden");
  }
  await page.keyboard.press("Tab");
  await fold.focus();
  await expect(time).toHaveCSS("visibility", "visible");
  expect(await foldGeometry(fold)).toEqual(before);
  await expect(help).toHaveText("4 steps - 1:29 PM · 1m 44.1s");
  await fold.evaluate((element) => (element as HTMLElement).blur());
  await fold.locator(".otk-turn-path-fold-badge").first().hover();
  await expect(time).toHaveCSS("visibility", "hidden");
  const outer = page.locator("#turns .otk-turn-path-fold-toggle").first();
  await outer.locator(".otk-turn-path-fold-sign").hover();
  await expect(outer.locator(".otk-turn-path-fold-hover-time"))
    .toHaveText("1:29 PM · 6s");
  await expect(outer.locator(".otk-turn-path-fold-hover-time"))
    .toHaveCSS("visibility", "visible");
  await expect(help).toHaveText("2 silent turns - 1:29 PM · 6s");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(time).toHaveCSS("transition-duration", "0s");
  for (const width of [800, 600]) {
    await page.mouse.move(1700, 900);
    await expect(help).toHaveCount(0);
    await page.locator("#fold-timing-scene").evaluate(
      (element, width) => element.style.width = `${width}px`,
      width,
    );
    await expect(time).toHaveCSS("display", "none");
    const target = width === 800
      ? pin.locator(".otk-turn-path-fold-sign")
      : fold.locator(".otk-turn-path-fold-steps.is-inline");
    await target.hover();
    await expect(help).toHaveText("4 steps - 1:29 PM · 1m 44.1s");
  }
});
