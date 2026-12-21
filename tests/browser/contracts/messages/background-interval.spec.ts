// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { completionDetails, revealAcquired } from "../../pages/transcript.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import type { Commands } from "../../../support/fixture-control.ts";

const action = (state: TestState, action: Commands["scenario"]["action"]) =>
  state.controller.call("scenario", {
    lease: state.lease.lease,
    target: "backgrounds",
    action,
  });
test.use({ profile: "contract-messages-running-layout" });

test("messages.background-interval-owns-one-frame-and-compact-chronology", {
  tag: ["@messages", "@sessions", "@contracts", "@scroll"],
}, async ({ isolatedState: state, page }, info) => {
  const { session } = await state.observe<{ session: string }>();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openSession(state, page, session);
  await action(state, "freeze");
  const interval = page.locator("[data-background-interval]");
  await expect(interval).toHaveCount(1);
  await expect(interval.locator(
    '[data-turn-path-members~="background-1"][data-turn-path-kind="permission-pending"]',
  )).toBeVisible();
  const original = await interval.elementHandle();
  await action(state, "release");
  await expect(
    interval.locator('[data-turn-path-kind="permission-allowed"]'),
  ).toHaveCount(1);
  await expect(
    interval.locator(
      '[data-turn-path-kind="permission-allowed"] .otk-turn-path-mark svg',
    ),
  ).toBeVisible();
  await expect(
    interval.locator(
      '[data-turn-path-kind="permission-allowed"] .otk-turn-path-chip-text',
    ),
  ).toHaveText("Permission once");
  await action(state, "freeze");
  await action(state, "release");
  await action(state, "succeed");
  await action(state, "hold");
  await action(state, "thaw");
  await action(state, "succeed");
  await action(state, "hold");
  await action(state, "thaw");
  await action(state, "succeed");
  await expect(interval).toHaveCount(1);
  await expect(interval).toHaveAttribute("data-count", "7");
  expect(
    await interval.evaluate(
      (element, original) => element === original,
      original,
    ),
  ).toBe(true);
  const fold = interval.getByRole("button", { name: /^\d+ steps$/ });
  const summary = fold.locator(".otk-turn-path-fold-fact").first();
  await expect(summary).toHaveText("3 steps");
  await expect(fold.locator("time")).toHaveCount(0);
  const root = page.locator(
    '.otk-virtual-list[aria-label="Transcript messages"]',
  );
  await expect(root).toHaveAttribute("data-acquired-count", "3");
  for (
    const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"], [
      "otk-light-stone",
      "stone",
    ]]
  ) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.evaluate(() => document.fonts.ready);
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    const facts = await summary.evaluate((element) => {
      const style = getComputedStyle(element);
      const box = element.closest(".otk-fold-card-surface")!
        .getBoundingClientRect();
      return {
        weight: style.fontWeight,
        height: box.height,
      };
    });
    expect(facts.weight).toBe("500");
    expect(facts.height).toBeLessThan(40);
    await page.screenshot({
      path: info.outputPath(`wp16-folded-${name}.png`),
      fullPage: true,
    });
    await fold.click();
    const stops = interval.locator("[data-turn-path-members]");
    await expect(stops).toHaveCount(6);
    await expect(
      interval.locator(
        '[data-turn-path-kind="permission-allowed"] .otk-turn-path-chip-text',
      ),
    ).toHaveText("Permission once (2)");
    const helpers = interval.locator(
      '[data-turn-path-kind="finish"] .otk-turn-path-chip',
    );
    await expect(helpers).toHaveCount(2);
    for (const helper of await helpers.all()) await helper.click();
    await expect(
      interval.getByRole("button", {
        name: /^Open helper session(?:$|:)/,
      }),
    ).toHaveCount(2);
    const records = await stops
      .evaluateAll((elements) =>
        elements.map((element) => ({
          ids: element.getAttribute("data-turn-path-members")!.split(" "),
          margin: getComputedStyle(element).marginBottom,
          top: element.getBoundingClientRect().top,
          bottom: element.getBoundingClientRect().bottom,
        }))
      );
    expect(records.flatMap((record) => record.ids)).toEqual(
      Array.from({ length: 7 }, (_, n) => `background-${n + 1}`),
    );
    for (let n = 0; n < records.length; n++) {
      expect(records[n].margin).toBe("0px");
      if (n) {
        expect(records[n].top - records[n - 1].bottom).toBeLessThanOrEqual(1);
      }
    }
    await page.screenshot({
      path: info.outputPath(`wp16-expanded-${name}.png`),
      fullPage: true,
    });
    for (const helper of await helpers.all()) await helper.click();
    await fold.click();
  }
  await action(state, "fail");
  await page.locator(".otk-composer-notice").getByRole("button", {
    name: "Show error",
    exact: true,
  }).click();
  const record = interval.locator('[data-turn-path-members~="background-7"]');
  const chip = record.locator(".otk-turn-path-chip");
  await expect(chip).toBeFocused();
  await chip.click();
  await expect(record.locator("[data-record-time]")).toHaveAttribute(
    "datetime",
    new Date(107).toISOString(),
  );
  await expect(record.locator("[data-record-time]")).toContainText(".107");
});

test("messages.success-only-interval-borrows-footer-and-direct-reveal", {
  tag: ["@messages", "@contracts"],
}, async ({ isolatedState: state, page }) => {
  const { session } = await state.observe<{ session: string }>();
  await state.product("prefs.set", { key: "expandRecords", value: true });
  await openSession(state, page, session);
  await action(state, "succeed");
  await expect(page.locator("[data-background-interval]")).toHaveCount(0);
  const details = completionDetails(page.locator("[data-role=assistant]"));
  const record = page.locator('[data-message="background-1"]');
  await expect(details).toBeVisible();
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(record).toHaveCount(0);
  await details.click();
  await expect(record).toBeVisible();
  await expect(record).toContainText("Run succeeded");
  await expect(page.locator("#otk-panel-content").locator(record)).toHaveCount(
    0,
  );
  await details.click();
  await expect(record).toHaveCount(0);
  // WP16 addendum 11: reader acquisition must also get through the
  // footer-owned fold, independently of the product's Show error command.
  await revealAcquired(page, '[data-message="background-1"]');
  await expect(record).toBeInViewport();
  await expect(record).toContainText("Run succeeded");
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await details.click();
  await expect(record).toHaveCount(0);
  await action(state, "fail");
  await page.locator(".otk-composer-notice").getByRole("button", {
    name: "Show error",
    exact: true,
  }).click();
  await expect(record).toBeFocused();
  await expect(details).toHaveAttribute("aria-expanded", "true");
});

test("messages.pending-breakout-reveal-and-settlement-retain-the-frame", {
  tag: ["@messages", "@contracts", "@attention"],
}, async ({ isolatedState: state, page }) => {
  const { session } = await state.observe<{ session: string }>();
  await openSession(state, page, session);
  await action(state, "freeze");
  const interval = page.locator("[data-background-interval]");
  const key = await interval.getAttribute("data-background-interval");
  await action(state, "fail");
  await page.locator(".otk-composer-notice").getByRole("button", {
    name: "Show error",
    exact: true,
  }).click();
  const pending = interval.locator(
    '[data-turn-path-kind="permission-pending"] .otk-turn-path-chip',
  );
  await expect(pending).toBeFocused();
  await action(state, "release");
  await expect(interval).toHaveAttribute("data-background-interval", key!);
  await expect(
    interval.locator('[data-turn-path-kind="permission-allowed"]'),
  ).toHaveCount(1);
  await expect(
    interval.locator(
      '[data-turn-path-kind="permission-allowed"] .otk-turn-path-chip-text',
    ),
  ).toHaveText("Permission once");
});

test("messages.failure-separates-safe-stretches-inside-one-background-frame", {
  tag: ["@messages", "@contracts", "@attention"],
}, async ({ isolatedState: state, page }) => {
  const { session } = await state.observe<{ session: string }>();
  await openSession(state, page, session);
  await action(state, "freeze");
  await action(state, "release");
  await action(state, "succeed");
  await action(state, "disconnect");
  await action(state, "freeze");
  await action(state, "release");
  // release settles all records, so restore the failed outcome before appending.
  await action(state, "disconnect");
  await action(state, "succeed");
  const interval = page.locator("[data-background-interval]");
  await expect(interval).toHaveCount(1);
  const failed = interval.locator(
    '[data-turn-path-kind="permission-rejected"]',
  );
  await expect(failed).toHaveCount(1);
  await expect(failed.locator(".otk-turn-path-chip-text")).toHaveText(
    "Background failed",
  );
  // Issue 2.42 keeps one chronological frame rather than partitioning stretches
  // around the failed breakout.
  await expect(
    interval.locator(
      '[data-turn-path-kind^="permission-"] .otk-turn-path-chip-text',
    ),
  ).toHaveText(["Permission once", "Background failed"]);
  const key = await interval.getAttribute("data-background-interval");
  await action(state, "stop");
  await expect(interval).toHaveAttribute("data-background-interval", key!);
  await interval.getByRole("button", { name: /^\d+ steps$/ }).click();
  await expect(failed).toHaveCount(0);
  await expect(
    interval.locator(
      '[data-turn-path-kind="permission-allowed"] .otk-turn-path-chip-text',
    ),
  ).toHaveText(["Permission once", "Background failed"]);
});
