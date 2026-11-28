// SPDX-License-Identifier: LGPL-3.0-only
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { expect } from "../../fixtures/evidence.ts";
import { surface } from "../../themes/overlays.ts";
import { assertCrumbCoverage } from "../../pages/crumbs.ts";
import { createHeldCrumbTask } from "../../pages/held-crumb-task.ts";
import { controlledRegion } from "../disclosure-contract.ts";

test.use({ profile: "contract-themes" });
test("menus.disclosure-publishes-dismissal-and-preserves-menu-keys", {
  tag: ["@menus", "@contracts"],
}, async ({ isolatedState: state, page }) => {
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "hold",
    sessionID: "tstv1-crumb-path",
  });
  await page.goto(state.url + "/#/local/tstv1-otk");
  const trigger = page.locator(".otk-subagents > button");
  const region = await controlledRegion(trigger);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.press("ArrowRight");
  await expect(region).toBeHidden();
  for (const key of ["Enter", "Space"]) {
    await trigger.press(key);
    await expect(region).toBeVisible();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("ArrowLeft");
    await expect(region).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(region).toBeHidden();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(trigger).toBeFocused();
  }
  await trigger.evaluate((button) => {
    if (!(button instanceof HTMLButtonElement)) {
      throw new Error("Expected a button");
    }
    button.click();
    button.click();
  });
  await expect(region).toBeHidden();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.click();
  await expect(region).toBeVisible();
  await page.locator(".otk-main").click({ position: { x: 8, y: 100 } });
  await expect(region).toBeHidden();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
});
test("menus.folded-menu-unpainted-focus-boundary", {
  tag: ["@menus", "@contracts"],
}, async ({ isolatedState: state, page }, info) => {
  await createHeldCrumbTask(state, "Geometry task");
  await page.setViewportSize({ width: 800, height: 900 });
  await page.goto(state.url + "/#/local/tstv1-otk");
  const observations: unknown[] = [];
  for (const reduced of [false, true]) {
    await state.product("prefs.set", { key: "reducedColors", value: reduced });
    await page.locator(".otk-subagents > button").click();
    const menu = page.locator(":popover-open [role=menu]");
    await expect(menu).toBeFocused();
    await expect(menu).toHaveCSS("outline-style", "none");
    await surface(page);
    observations.push(
      await menu.evaluate((element) => {
        const css = getComputedStyle(element);
        return {
          focusVisible: element.matches(":focus-visible"),
          outlineStyle: css.outlineStyle,
          outlineWidth: css.outlineWidth,
        };
      }),
    );
    await page.keyboard.press("Escape");
    // Exercise the pointer opening again after real keyboard modality, as the
    // full sweep does between its ordinary and reduced-color collections.
    await page.keyboard.press("Control+k");
    await expect(page.locator("input[name=command-search]")).toBeFocused();
    await page.keyboard.press("Escape");
  }
  await info.attach("focus-boundaries", {
    body: JSON.stringify(observations),
    contentType: "application/json",
  });
});

test("menus.crumb-coverage-rejects-an-omitted-ancestor", {
  tag: ["@menus", "@contracts"],
}, () => {
  assertCrumbCoverage(
    ["root", "selected"],
    ["root", "selected"],
    ["selected"],
    ["selected"],
  );
  expect(() =>
    assertCrumbCoverage(["root", "selected"], ["selected"], ["selected"], [
      "selected",
    ])
  )
    .toThrow();
});
