// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { createHeldCrumbTask } from "../../pages/held-crumb-task.ts";
import { taskTabList } from "../../pages/task-strip.ts";
import { selectionGeometry } from "../../../support/selection-geometry.ts";
import type { CDPSession } from "@playwright/test";
test.use({ profile: "contract-visual-inbox" });
test("visual.selection-marks-real-boxes-state-and-reduced-colours", {
  tag: ["@visual", "@isolated"],
}, async ({ isolatedState: state, page, context }) => {
  const task = await createHeldCrumbTask(state, "Selection chain");
  // Crumbs display Open members, not every session in the ancestry chain.
  for (let n = 1; n <= 11; n++) {
    await state.product("sessions.opened", {
      sessionID: `tstv1-visual-${n}`,
      opened: true,
    });
  }
  const otherTasks = await Promise.all(
    ["Next task", "Later task"].map((name) =>
      state.product("tasks.create", { directory: state.directory, name })
    ),
  );
  await state.product("layout.patch", { rightCollapsed: false });
  await page.goto(state.url + "/#/local/tstv1-otk");
  await expect(page.locator(".otk-subagents")).toBeVisible();
  await expect(page.locator(".otk-session-row[aria-current=page]"))
    .toBeVisible();
  const cdp = await context.newCDPSession(page),
    port = {
      send: (method: string, params = {}) =>
        cdp.send(method as Parameters<CDPSession["send"]>[0], params),
    };
  const observe = async (selector: string, minimum: number) => {
    const items = await selectionGeometry(port, selector);
    expect(items.length, selector).toBeGreaterThanOrEqual(minimum);
    for (const item of items) {
      expect(item.shift).toBe(0);
      expect(item.position).toBe("static");
      if (item.orientation === "vertical") {
        expect([item.w, item.h]).toEqual([3, 14]);
        expect(item.centred).toBeLessThanOrEqual(.5);
        // Style7 finding 5 places Tree's mark outside the row highlight.
        // notes/2026-11-21-style7fix.md; decisions 33/54 retain state/paint ownership.
        expect(item.start).toBe(item.external ? 0 : 3);
      } else {
        expect(item.h).toBe(2);
        expect([item.start, item.end, item.bottom]).toEqual([8, 8, 0]);
      }
      expect(item.paint === "rgba(0, 0, 0, 0)").toBe(!item.selected);
      if (item.ariaSelected !== null) {
        expect(item.ariaSelected === "true").toBe(item.selected);
      }
      if (item.ariaPressed !== null) {
        expect(item.ariaPressed === "true").toBe(item.selected);
      }
      if (item.ariaCurrent !== null) expect(item.ariaCurrent).toBe("page");
    }
  };
  const observeNavigation = async (selector: string, minimum: number) => {
    const items = await page.locator(`${selector}:visible`).evaluateAll((
      nodes,
    ) =>
      nodes.map((node) => {
        const selected = node.matches(".is-selected, .is-current");
        const style = getComputedStyle(node);
        const before = node.getBoundingClientRect();
        const state = node.classList.contains("is-current")
          ? "is-current"
          : "is-selected";
        node.classList.toggle(state);
        const after = node.getBoundingClientRect();
        node.classList.toggle(state);
        return {
          selected,
          navigation: node.classList.contains("otk-navigation"),
          fill: style.backgroundColor,
          shadow: style.boxShadow,
          accent: style.getPropertyValue("--otk-accent").trim(),
          beforePaint: getComputedStyle(node, "::before").backgroundColor,
          afterPaint: getComputedStyle(node, "::after").backgroundColor,
          shift: Math.max(
            Math.abs(before.width - after.width),
            Math.abs(before.height - after.height),
          ),
        };
      })
    );
    expect(items.length, selector).toBeGreaterThanOrEqual(minimum);
    for (const item of items) {
      expect(item.navigation).toBe(true);
      expect(item.shift).toBe(0);
      expect(item.beforePaint).toBe("rgba(0, 0, 0, 0)");
      expect(item.afterPaint).toBe("rgba(0, 0, 0, 0)");
      if (item.selected) {
        expect(item.fill).toBe("rgba(0, 0, 0, 0)");
        expect(item.shadow).toContain("inset");
        expect(item.shadow).toContain("1.5px");
      }
    }
  };
  try {
    for (const reduced of [false, true]) {
      await state.product("prefs.set", {
        key: "reducedColors",
        value: reduced,
      });
      await expect.poll(() =>
        page.locator("html").evaluate((el) =>
          el.hasAttribute("data-otk-reduced-colors")
        )
      ).toBe(reduced);
      await observeNavigation(".otk-project-inbox [data-project]", 4);
      await expect(
        page.locator(
          ".otk-tree-heading:has(> .otk-project-row) > .otk-tree-selection",
        ),
      ).toHaveCount(0);
      await observe(".otk-project-sessions [data-otk-selection]", 10);
      const tabs = taskTabList(page);
      await expect(tabs.getByRole("tab", { selected: true })).toHaveAttribute(
        "data-tab",
        task.id,
      );
      for (const other of otherTasks) {
        await expect(tabs.getByRole("tab", { name: other.name }))
          .toHaveAttribute("aria-selected", "false");
      }
      await observeNavigation(
        ".otk-task-list [role=tab][data-otk-selection]",
        3,
      );
      const trail = page.getByRole("navigation", { name: "Task sessions" });
      await expect(trail.locator("[data-crumb]")).toHaveCount(12);
      await expect(trail.locator('[aria-current="page"]')).toHaveAttribute(
        "data-crumb",
        "tstv1-otk",
      );
      await expect(trail.locator("[data-otk-selection]")).toHaveCount(0);
      await observeNavigation('.otk-session-crumb[aria-current="page"]', 1);
      await observeNavigation(".otk-panel-icons [data-otk-selection]", 1);
      await page.locator(".otk-subagents > button").click();
      await expect(page.locator(":popover-open:not(.otk-popover-tooltip)"))
        .toBeVisible();
      await observe(
        ".otk-subagents .otk-menu-items [data-otk-selection]",
        1,
      );
      await page.keyboard.press("Escape");
      await expect(page.locator(":popover-open:not(.otk-popover-tooltip)"))
        .toHaveCount(0);
      await page.keyboard.press("Control+k");
      await expect(page.locator("input[name=command-search]")).toBeVisible();
      await observe(".otk-palette-list [data-otk-selection]", 5);
      await page.locator("input[name=command-search]").fill("Choose theme");
      await expect(page.locator(".otk-palette-list button")).toHaveCount(1);
      await page.keyboard.press("Enter");
      await expect(page.locator("[data-theme-choice][aria-pressed=true]"))
        .toBeVisible();
      await observe("[data-theme-choice]", 4);
      await page.keyboard.press("Escape");
      await expect(page.locator("dialog[open]")).toHaveCount(0);
    }
  } finally {
    await cdp.detach();
  }
});
