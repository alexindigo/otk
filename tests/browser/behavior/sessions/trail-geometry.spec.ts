// SPDX-License-Identifier: LGPL-3.0-only
import { setTextSize } from "../../pages/text-size.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { viewByUrl } from "../../pages/sessions.ts";

const root = "tstv1-otk";
const helper = "tstv1-group-a";
const nested = "tstv1-trail-nested";

test.use({
  profile: "contract-sessions-tab-groups",
  viewport: { width: 640, height: 800 },
});

test.beforeEach(async ({ isolatedState: state, page }) => {
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "hold",
    target: "trail-decisions",
  });
  await setTextSize(state, page, "125");
  await state.product("layout.patch", {
    leftCollapsed: false,
    // D74: crowd the conversation without an open sheet covering its controls.
    rightCollapsed: true,
  });
});

test("sessions.compact-trail-keeps-complete-crumb-frames", {
  tag: "@sessions",
}, async ({ isolatedState: state, page }) => {
  await viewByUrl(state, page, nested);
  const trail = page.locator(".otk-trail");
  const lane = trail.locator(".otk-overflow-items");
  const current = lane.locator('[aria-current="page"]');
  await expect(current).toHaveAttribute("data-crumb", nested);
  await expect.poll(() =>
    lane.locator("[data-crumb]").evaluateAll((nodes) =>
      new Set(nodes.map((n) => Math.round(n.getBoundingClientRect().top))).size
    )
  ).toBeGreaterThan(1);
  await expect(current).toHaveCSS("border-block-end-width", "0px");
  const accentOutline = await current.evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.boxShadow = "inset 0 0 0 1.5px var(--otk-accent)";
    el.append(probe);
    const shadow = getComputedStyle(probe).boxShadow;
    probe.remove();
    return shadow;
  });
  expect(accentOutline).not.toBe("none");
  await expect(current).toHaveCSS("box-shadow", accentOutline);
  for (
    const other of await lane.locator('[data-crumb]:not([aria-current="page"])')
      .all()
  ) {
    await expect(other).toHaveCSS("box-shadow", "none");
  }
  await expect(current.locator(".otk-trail-title")).toHaveCSS(
    "text-decoration-line",
    "none",
  );
  await expect.poll(() =>
    lane.evaluate((node) => {
      const bounds = node.getBoundingClientRect();
      const rows = Array.from(node.querySelectorAll(".otk-trail-link"));
      return rows.map((row) => {
        const link = row.querySelector("[data-crumb]")!;
        const title = link.querySelector(".otk-trail-title")!;
        const box = link.getBoundingClientRect();
        return {
          id: link.getAttribute("data-crumb"),
          withinLane: box.left >= bounds.left - 0.5 &&
            box.right <= bounds.right + 0.5,
          titleFits: title.scrollWidth <= title.clientWidth + 1 ||
            getComputedStyle(title).textOverflow === "ellipsis",
        };
      });
    })
  ).toEqual([root, helper, nested].map((id) => ({
    id,
    withinLane: true,
    titleFits: true,
  })));
  // All ancestors stay keyboard reachable despite the narrow viewport.
  await current.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(lane.locator(`[data-crumb="${helper}"]`)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(current).toHaveAttribute("data-crumb", helper);
  await page.setViewportSize({ width: 1920, height: 800 });
  await expect.poll(() =>
    lane.locator("[data-crumb]").evaluateAll((nodes) =>
      new Set(nodes.map((n) => Math.round(n.getBoundingClientRect().top))).size
    )
  ).toBe(1);
  await expect(
    lane.locator(".otk-trail-link").first().locator(".otk-trail-separator"),
  )
    .toHaveCount(0);
  await expect(
    lane.locator(".otk-trail-link").last().locator(".otk-trail-separator"),
  )
    .toBeVisible();
  await lane.locator(`[data-crumb="${root}"]`).click();
  await expect(current).toHaveAttribute("data-crumb", root);
});
