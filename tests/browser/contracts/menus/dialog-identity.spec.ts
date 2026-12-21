// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { Page } from "@playwright/test";

test.use({ profile: "contract-menus-dialog" });
test.beforeEach(async ({ isolatedState: state, page }) => {
  await page.goto(state.url);
  await page.locator("#origin").click();
});
const events = (page: Page) => page.evaluate<string[]>("dialogTest.events");
const input = (page: Page) => page.locator("dialog[open] input[name=taskName]");
test("menus.dialog-frame-outlives-its-invocations", {
  tag: ["@menus", "@isolated"],
}, async ({ page }) => {
  await page.evaluate("dialogTest.task('First task')");
  await expect(input(page)).toHaveValue("First task");
  const frame = (await page.locator("dialog[open]").elementHandle())!;
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  expect(await frame.evaluate((el) => el.isConnected)).toBe(true);
  await page.evaluate("dialogTest.probe('Second dialog')");
  await expect(page.getByRole("dialog", { name: "Second dialog" }))
    .toBeVisible();
  expect(
    await frame.evaluate((el) => el === document.querySelector("dialog[open]")),
  ).toBe(true);
  await page.evaluate("dialogTest.task('Third dialog')");
  await expect(input(page)).toHaveValue("Third dialog");
  expect(
    await frame.evaluate((el) => el === document.querySelector("dialog[open]")),
  ).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.locator("#origin")).toBeFocused();
});
for (const close of ["escape", "command", "handle"]) {
  test(`menus.dialog-returns-focus-to-replaced-origin-${close}`, {
    tag: ["@menus", "@isolated"],
  }, async ({ page }) => {
    await page.evaluate(
      "dialogTest.task('Replacement origin').then(handle=>globalThis.originDialog=handle)",
    );
    await expect(input(page)).toHaveValue("Replacement origin");
    const prior = await page.locator("#origin").elementHandle();
    await page.evaluate("dialogTest.replaceOrigin()");
    await expect.poll(() => prior!.evaluate((el) => el.isConnected)).toBe(
      false,
    );
    await expect(page.locator("#origin")).toHaveCount(1);
    if (close === "escape") await page.keyboard.press("Escape");
    else if (close === "command") await page.evaluate("dialogTest.close()");
    else await page.evaluate("originDialog.close()");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(page.locator("#origin")).toBeFocused();
  });
}
for (const query of ["", "Consumer action"]) {
  test(`menus.palette-availability-query-${query ? "filtered" : "empty"}`, {
    tag: ["@menus", "@isolated"],
  }, async ({ page }) => {
    await page.evaluate("dialogTest.available(false);dialogTest.palette()");
    const search = page.locator("input[name=command-search]");
    await search.fill(query);
    const action = page.locator('[data-command="consumer.action"]');
    await expect(action).toHaveCount(0);
    await expect(page.locator(".otk-palette-list button:disabled")).toHaveCount(
      0,
    );
    await page.evaluate("dialogTest.available(true)");
    await expect(action).toBeEnabled();
    await page.evaluate("dialogTest.available(false)");
    await expect(action).toHaveCount(0);
    await search.fill("");
    await expect(action).toHaveCount(0);
    await page.evaluate("dialogTest.available(true)");
    await action.click();
    await expect(search).toHaveCount(0);
    expect(await events(page)).toEqual(["action", "palette:closed"]);
  });
}
test("menus.same-type-task-replacement-owns-form-save-and-focus", {
  tag: ["@menus", "@isolated"],
}, async ({ page }) => {
  await page.evaluate("dialogTest.task('First task')");
  await input(page).fill("Unsaved first edit");
  await page.evaluate("dialogTest.task('Second task')");
  await expect(input(page)).toHaveValue("Second task");
  await input(page).fill("Second edit");
  await page.locator("button[type=submit]").click();
  await expect.poll(() => events(page)).toEqual([
    "save:Second task:Second edit",
  ]);
  await page.evaluate("dialogTest.finish()");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(page.locator("#origin")).toBeFocused();
});
test("menus.late-task-save-preserves-replacement", {
  tag: ["@menus", "@isolated"],
}, async ({ page }) => {
  await page.evaluate("dialogTest.task('Saving task')");
  await input(page).waitFor();
  await page.locator("button[type=submit]").click();
  await expect.poll(() => events(page)).toContain(
    "save:Saving task:Saving task",
  );
  await page.evaluate("dialogTest.task('Replacement task')");
  await expect(input(page)).toHaveValue("Replacement task");
  await page.evaluate("dialogTest.finish()");
  await expect.poll(() => events(page)).toContain("saved:Saving task");
  // The injected save finished; observe its caller's ensuing rendered close
  // decision before judging whether the replacement survived that completion.
  await page.evaluate(() =>
    new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    )
  );
  await expect(input(page)).toHaveValue("Replacement task");
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(page.locator("#origin")).toBeFocused();
});
test("menus.dialog-invocation-content-dismiss-teardown-and-close-handles", {
  tag: ["@menus", "@isolated"],
}, async ({ page }) => {
  await page.evaluate(
    "dialogTest.probe('First').then(handle=>globalThis.firstDialog=handle)",
  );
  await expect.poll(() => events(page)).toContain("mount:First");
  await page.evaluate("dialogTest.probe('Second')");
  await expect(page.getByRole("dialog", { name: "Second", exact: true }))
    .toBeVisible();
  expect(await events(page)).toEqual([
    "mount:First",
    "dispose:First",
    "mount:Second",
  ]);
  expect(await page.evaluate("dialogTest.inputs[0]()")).toBe("First");
  await page.evaluate("firstDialog.close();dialogTest.closes[0]()");
  await expect(page.getByRole("dialog", { name: "Second", exact: true }))
    .toBeVisible();
  await page.keyboard.press("Escape");
  await expect.poll(() => events(page)).toContain("dismiss:Second");
  await expect(page.getByRole("dialog", { name: "Second", exact: true }))
    .toBeVisible();
  await page.evaluate("dialogTest.task('Different type')");
  await expect(input(page)).toHaveValue("Different type");
  await page.evaluate("dialogTest.closes[1]();firstDialog.close()");
  await expect(input(page)).toHaveValue("Different type");
  await page.evaluate("dialogTest.close()");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
});
test("menus.deferred-feature-dismissal-is-invocation-bound", {
  tag: ["@menus", "@isolated"],
}, async ({ page }) => {
  await page.evaluate("dialogTest.probe('First dismissal')");
  await expect(
    page.getByRole("dialog", { name: "First dismissal", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect.poll(() => page.evaluate("dialogTest.dismissCloses.length"))
    .toBe(1);
  await page.evaluate("dialogTest.dismissCloses[0]()");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.evaluate("dialogTest.probe('Deferred dismissal')");
  await expect(
    page.getByRole("dialog", { name: "Deferred dismissal", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect.poll(() => page.evaluate("dialogTest.dismissCloses.length"))
    .toBe(2);
  await page.evaluate("dialogTest.probe('Replacement dismissal')");
  const replacement = page.getByRole("dialog", {
    name: "Replacement dismissal",
    exact: true,
  });
  await expect(replacement).toBeVisible();
  await page.evaluate("dialogTest.dismissCloses[1]()");
  await expect(replacement).toBeVisible();
  await page.keyboard.press("Escape");
  await expect.poll(() => page.evaluate("dialogTest.dismissCloses.length"))
    .toBe(3);
  await page.evaluate("dialogTest.dismissCloses[2]()");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
});
test("menus.standalone-palette-injected-close-callback", {
  tag: ["@menus", "@isolated"],
}, async ({ page }) => {
  await page.evaluate("dialogTest.palette()");
  await page.locator('[data-command="consumer.action"]').click();
  await expect.poll(() => events(page)).toEqual(["action", "palette:closed"]);
  await expect(page.locator("input[name=command-search]")).toHaveCount(0);
});

for (
  const { pose, branch, action, accepted } of [
    {
      pose: "whole-session",
      branch: "using the whole session",
      action: "Cancel",
      accepted: false,
    },
    {
      pose: "through-reply",
      branch: "through the reply at 2:35 PM",
      action: "Fork",
      accepted: true,
    },
  ]
) {
  test(`menus.fork-confirm-scene-${pose}`, {
    tag: ["@menus", "@isolated"],
  }, async ({ page }, info) => {
    const message = `Create a fork of "Release readiness review" ${branch}.`;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(page.locator("html")).toHaveAttribute(
      "data-otk-theme",
      "otk-dark",
    );
    await page.evaluate(
      `dialogTest.openForkConfirmation(${JSON.stringify(message)})`,
    );
    const dialog = page.getByRole("dialog", {
      name: "Fork session?",
      exact: true,
    });
    await expect(dialog.and(page.locator(":modal"))).toBeVisible();
    await expect(dialog).toHaveAttribute("data-dialog", "confirm-action");
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    const fork = dialog.getByRole("button", { name: "Fork", exact: true });
    await expect(cancel).toBeEnabled();
    await expect(fork).toBeEnabled();
    expect(await events(page)).toEqual([]);

    for (const width of [1280, 600]) {
      await page.setViewportSize({ width, height: 800 });
      await page.mouse.move(0, 799);
      await expect(dialog.getByText(message, { exact: true })).toBeInViewport({
        ratio: 1,
      });
      await expect(cancel).toBeInViewport({ ratio: 1 });
      await expect(fork).toBeInViewport({ ratio: 1 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({
        path: info.outputPath(`fork-confirm-${pose}-${width}.png`),
        animations: "disabled",
        caret: "hide",
      });
    }

    await dialog.getByRole("button", { name: action, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => events(page)).toEqual([`fork:${accepted}`]);
    await expect(page.locator("#origin")).toBeFocused();
  });
}
