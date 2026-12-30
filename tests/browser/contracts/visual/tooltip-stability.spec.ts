// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator, Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({
  profile: "contract-visual-styles",
  timezoneId: "America/Los_Angeles",
});

declare global {
  interface Window {
    tooltipWitness: {
      toggles: string[];
      failures: string[];
      samples: number;
      stop(): void;
    };
  }
}

/** beforetoggle cannot coalesce a close/reopen into an apparently stable toggle. */
async function beginWitness(page: Page) {
  await page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>(
      ".otk-popover-tooltip:popover-open",
    )!;
    const witness = {
      toggles: [] as string[],
      failures: [] as string[],
      samples: 0,
      stop,
    };
    let frame = 0;
    function beforetoggle(event: Event) {
      if ((event.target as HTMLElement).matches(".otk-popover-tooltip")) {
        witness.toggles.push((event as ToggleEvent).newState);
      }
    }
    function sample() {
      witness.samples++;
      const open = document.querySelectorAll(
        ".otk-popover-tooltip:popover-open",
      );
      const style = getComputedStyle(panel);
      if (
        open.length !== 1 || open[0] !== panel ||
        !panel.isConnected || style.visibility !== "visible" ||
        style.display === "none" || Number(style.opacity) === 0
      ) witness.failures.push("Tooltip lost its visible native panel");
      frame = requestAnimationFrame(sample);
    }
    function stop() {
      cancelAnimationFrame(frame);
      document.removeEventListener("beforetoggle", beforetoggle, true);
    }
    document.addEventListener("beforetoggle", beforetoggle, true);
    (globalThis as unknown as Window).tooltipWitness = witness;
    frame = requestAnimationFrame(sample);
  });
}

async function assertStable(page: Page, stop = false) {
  const witness = await page.evaluate(async (stop) => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
    const witness = (globalThis as unknown as Window).tooltipWitness;
    if (stop) witness.stop();
    return {
      toggles: witness.toggles,
      failures: witness.failures,
      sampled: witness.samples > 0,
    };
  }, stop);
  expect(witness).toEqual({ toggles: [], failures: [], sampled: true });
}

async function showHelp(target: Locator, page: Page) {
  const content = await target.getAttribute("aria-description");
  expect(content).toBeTruthy();
  await target.hover();
  await expect(page.getByRole("tooltip")).toHaveText(content!);
}

async function moveToButtonGap(fold: Locator, page: Page) {
  const point = await fold.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    for (let x = rect.right - 2; x > rect.left; x -= 2) {
      const y = rect.y + rect.height / 2;
      if (
        document.elementFromPoint(x, y)?.closest("[data-otk-tooltip]") ===
          element
      ) return { x, y };
    }
    throw new Error("Fold must have a button-owned gap between its badges");
  });
  await page.mouse.move(point.x, point.y);
}

test(
  "visual.tooltip-dense-search-badge-falls-back-without-covering-its-anchor",
  { tag: ["@visual", "@isolated", "@messages"] },
  async ({ isolatedState: state, page }) => {
    await page.setViewportSize({ width: 1800, height: 1000 });
    await page.goto(`${state.url}/?scene=fold-timing`);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    // Pick the search badge by its accessible summary, not its icon markup.
    const search = page.locator("#steps .otk-turn-path-fold-badge")
      .filter({ hasText: "x 1" }).and(
        page.getByRole("img", { name: "1 search", exact: true }),
      );
    await expect(search).toHaveCount(1);
    await search.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const regions = [
        [0, 0, innerWidth, rect.top - 1],
        [0, rect.bottom + 1, innerWidth, innerHeight - rect.bottom - 1],
        [0, rect.top - 1, rect.left - 1, rect.height + 2],
        [
          rect.right + 1,
          rect.top - 1,
          innerWidth - rect.right - 1,
          rect.height + 2,
        ],
      ];
      for (const [left, top, width, height] of regions) {
        const control = document.createElement("button");
        control.className = "dense-transcript-control";
        control.textContent = "Unrelated transcript action";
        Object.assign(control.style, {
          position: "fixed",
          left: `${left}px`,
          top: `${top}px`,
          width: `${width}px`,
          height: `${height}px`,
          pointerEvents: "none",
        });
        document.body.append(control);
      }
    });
    await showHelp(search, page);
    const geometry = await search.evaluate((element) => {
      const panel = document.querySelector<HTMLElement>("[role=tooltip]")!;
      const face = panel.querySelector(".otk-surface")!;
      const anchor = element.getBoundingClientRect();
      const rect = face.getBoundingClientRect();
      return {
        side: panel.dataset.helpSide,
        fits: rect.left >= 0 && rect.top >= 0 &&
          rect.right <= innerWidth && rect.bottom <= innerHeight,
        clearsAnchor: rect.right <= anchor.left || rect.left >= anchor.right ||
          rect.bottom <= anchor.top || rect.top >= anchor.bottom,
        passive: getComputedStyle(panel).pointerEvents === "none",
      };
    });
    expect(geometry.side).toMatch(/^(after|before|above|below)$/);
    expect(geometry.fits).toBe(true);
    expect(geometry.clearsAnchor).toBe(true);
    expect(geometry.passive).toBe(true);
  },
);

test(
  "visual.tooltip-pending-dwell-survives-scroll-and-pointer-micro-jitter",
  { tag: ["@visual", "@isolated", "@messages"] },
  async ({ isolatedState: state, page }) => {
    await page.setViewportSize({ width: 1800, height: 1000 });
    await page.goto(`${state.url}/?scene=fold-timing`);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    await page.clock.install({ time: 0 });
    await page.clock.pauseAt(1000);
    const badge = page.locator("#steps .otk-turn-path-fold-badge").first();
    const delay = await page.evaluate(() => {
      const value = getComputedStyle(document.documentElement)
        .getPropertyValue("--hover-open-delay").trim();
      return parseFloat(value) * (value.endsWith("ms") ? 1 : 1000);
    });
    expect(delay).toBeGreaterThan(0);
    await badge.hover();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    const rect = (await badge.boundingBox())!;
    for (const offset of [1, -1, 2]) {
      await page.clock.runFor(delay / 4);
      await page.mouse.move(
        rect.x + rect.width / 2 + offset,
        rect.y + rect.height / 2,
      );
      await page.evaluate(() => document.dispatchEvent(new Event("scroll")));
      await expect(page.getByRole("tooltip")).toHaveCount(0);
    }
    // Advance the original deadline, not a new deadline after the final event.
    await page.clock.runFor(delay / 4 + 1);
    await expect(page.getByRole("tooltip")).toHaveText(
      (await badge.getAttribute("aria-description"))!,
    );
  },
);

test(
  "visual.tooltip-transfers-badge-button-sibling-without-native-toggle-churn",
  {
    tag: ["@visual", "@isolated", "@messages"],
  },
  async ({ isolatedState: state, page }) => {
    await page.setViewportSize({ width: 1800, height: 1000 });
    await page.goto(`${state.url}/?scene=fold-timing`);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    const fold = page.locator("#steps .otk-turn-path-fold-toggle");
    const badges = fold.locator(".otk-turn-path-fold-badge");
    expect(await badges.count()).toBeGreaterThan(1);
    await showHelp(badges.nth(0), page);
    await beginWitness(page);
    for (let repeat = 0; repeat < 3; repeat++) {
      await moveToButtonGap(fold, page);
      await expect(page.getByRole("tooltip")).toHaveText(
        (await fold.getAttribute("aria-description"))!,
      );
      await assertStable(page);
      await showHelp(badges.nth(1), page);
      await assertStable(page);
      await showHelp(badges.nth(0), page);
      await assertStable(page);
    }
    // The new origin owns detach watching: removing the old one cannot close it.
    await showHelp(badges.nth(1), page);
    await badges.nth(0).evaluate((element) => element.remove());
    await assertStable(page, true);
    await page.mouse.move(1700, 900);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
  },
);

test(
  "visual.tooltip-stationary-live-content-and-programmatic-focus-stay-open",
  {
    tag: ["@visual", "@isolated", "@messages"],
  },
  async ({ isolatedState: state, page }) => {
    await page.setViewportSize({ width: 1800, height: 1000 });
    await page.goto(`${state.url}/?scene=fold-timing`);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    await page.mouse.click(1700, 900);
    const fold = page.locator("#steps .otk-turn-path-fold-toggle");
    const badge = fold.locator(".otk-turn-path-fold-badge").first();
    await showHelp(badge, page);
    await beginWitness(page);
    for (
      const content of [
        "Updated live badge",
        "Updated live badge",
        "Longer live badge detail\n- still the same native panel",
      ]
    ) {
      await badge.evaluate((element, content) => {
        element.setAttribute("aria-description", content);
      }, content);
      await expect(page.getByRole("tooltip")).toHaveText(content);
      await assertStable(page);
    }
    const focusVisible = await page.evaluate(() => {
      const target = document.createElement("button");
      target.textContent = "Restored focus";
      target.dataset.otkTooltip = "action";
      target.setAttribute("aria-description", "Not the pointer's help");
      document.body.append(target);
      target.focus(
        { preventScroll: true, focusVisible: false } as FocusOptions,
      );
      return target.matches(":focus-visible");
    });
    expect(focusVisible).toBe(false);
    await expect(page.getByRole("tooltip")).toContainText(
      "Longer live badge detail",
    );
    await assertStable(page);
    // Removing help falls back to the still-hovered fold, not a new native popup.
    await badge.evaluate((element) =>
      element.removeAttribute("aria-description")
    );
    await expect(page.getByRole("tooltip")).toHaveText(
      (await fold.getAttribute("aria-description"))!,
    );
    await assertStable(page, true);
  },
);

test(
  "visual.tooltip-ignores-unrelated-scroll-and-reconciles-ancestor-compensation",
  {
    tag: ["@visual", "@isolated", "@messages"],
  },
  async ({ isolatedState: state, page }) => {
    await page.setViewportSize({ width: 1800, height: 1000 });
    await page.goto(`${state.url}/?scene=fold-timing`);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    await page.evaluate(() => {
      const scene = document.querySelector("#fold-timing-scene")!;
      const scroll = document.createElement("div");
      scroll.id = "tooltip-ancestor-scroll";
      scroll.style.cssText = "height:500px;overflow:auto";
      scene.before(scroll);
      scroll.append(scene);
      const filler = document.createElement("div");
      filler.style.height = "1000px";
      scroll.append(filler);
      const unrelated = document.createElement("div");
      unrelated.id = "tooltip-unrelated-scroll";
      unrelated.style.cssText =
        "position:fixed;right:10px;top:10px;width:80px;height:100px;overflow:auto";
      unrelated.append(filler.cloneNode());
      document.body.append(unrelated);
    });
    const badge = page.locator("#steps .otk-turn-path-fold-badge").first();
    await showHelp(badge, page);
    await beginWitness(page);
    await page.locator("#tooltip-unrelated-scroll").evaluate(
      async (element) => {
        const scrolled = new Promise((resolve) =>
          element.addEventListener("scroll", resolve, { once: true })
        );
        element.scrollTop = 30;
        await scrolled;
      },
    );
    await assertStable(page);
    const before = await badge.boundingBox();
    await page.locator("#tooltip-ancestor-scroll").evaluate(async (element) => {
      const scrolled = new Promise((resolve) =>
        element.addEventListener("scroll", resolve, { once: true })
      );
      // Live content grows above the reader; the viewport compensates that growth.
      (element as HTMLElement).style.paddingTop = "30px";
      element.scrollTop = 30;
      await scrolled;
    });
    expect(await badge.boundingBox()).toEqual(before);
    await expect(page.getByRole("tooltip")).toHaveText(
      (await badge.getAttribute("aria-description"))!,
    );
    await assertStable(page, true);
    // A real scroll that moves the anchor out from under the pointer dismisses it.
    await page.locator("#tooltip-ancestor-scroll").evaluate((element) => {
      element.scrollTop = 400;
    });
    await expect(page.getByRole("tooltip")).toHaveCount(0);
  },
);

test(
  "visual.tooltip-genuine-exit-escape-click-and-native-close-retire-session",
  {
    tag: ["@visual", "@isolated", "@messages"],
  },
  async ({ isolatedState: state, page }) => {
    await page.setViewportSize({ width: 1800, height: 1000 });
    await page.goto(`${state.url}/?scene=fold-timing`);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    const badges = page.locator("#steps .otk-turn-path-fold-badge");
    await showHelp(badges.nth(0), page);
    await page.mouse.move(1700, 900);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await showHelp(badges.nth(0), page);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await showHelp(badges.nth(1), page);
    await page.mouse.click(1700, 900);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await showHelp(badges.nth(0), page);
    await page.getByRole("tooltip").evaluate((element) =>
      (element as HTMLElement).hidePopover()
    );
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await showHelp(badges.nth(1), page);
  },
);
