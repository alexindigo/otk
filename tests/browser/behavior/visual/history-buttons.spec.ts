// SPDX-License-Identifier: LGPL-3.0-only
import type { Page, TestInfo } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({
  profile: "contract-sessions-default",
  viewport: { width: 1440, height: 900 },
});

const themes = {
  dark: "otk-dark",
  linen: "otk-light",
  stone: "otk-light-stone",
};

function markRequests(page: Page) {
  const failures: string[] = [];
  page.on("requestfailed", (request) => {
    if (request.url().includes("otk-mark")) failures.push(request.url());
  });
  page.on("response", (response) => {
    if (response.url().includes("otk-mark") && response.status() >= 400) {
      failures.push(`${response.status()} ${response.url()}`);
    }
  });
  return failures;
}

async function branding(page: Page, info: TestInfo) {
  const mark = page.locator(".otk-inbox-mark");
  await expect(mark).toBeVisible();
  await expect.poll(() =>
    mark.evaluate((element: HTMLImageElement) =>
      element.complete && element.naturalWidth > 0
    )
  ).toBe(true);
  const measured = await mark.evaluate((element: HTMLImageElement) => {
    const identity = element.closest(".otk-inbox-identity")!;
    const rect = (node: Element) =>
      node.getBoundingClientRect().toJSON() as DOMRect;
    const density = Math.min(3, Math.ceil(devicePixelRatio));
    const source = element.srcset.split(", ").find((value) =>
      value.endsWith(`${density}x`)
    )!;
    const svg = new DOMParser().parseFromString(
      decodeURIComponent(
        document.querySelector<HTMLLinkElement>("link[rel=icon]")!.href.split(
          ",",
        ).slice(1).join(","),
      ),
      "image/svg+xml",
    );
    return {
      mark: rect(element),
      history: rect(identity.querySelector("nav")!),
      wordmark: rect(identity.querySelector("strong")!),
      currentSrc: element.currentSrc,
      expectedSrc: source.slice(0, -3),
      faviconMark: svg.querySelector("image")?.getAttribute("href"),
    };
  });
  await info.attach("branding", {
    body: JSON.stringify(measured),
    contentType: "application/json",
  });
  expect(measured.mark.width).toBe(16);
  expect(measured.mark.height).toBe(16);
  expect(measured.history.right).toBeLessThan(measured.mark.left);
  expect(measured.mark.right).toBeLessThan(measured.wordmark.left);
  expect(measured.mark.top + measured.mark.height / 2).toBe(
    measured.history.top + measured.history.height / 2,
  );
  expect(measured.currentSrc).toBe(measured.expectedSrc);
  await expect.poll(() =>
    page.locator("link[rel=icon]").evaluate((icon: HTMLLinkElement) => {
      const svg = new DOMParser().parseFromString(
        decodeURIComponent(icon.href.split(",").slice(1).join(",")),
        "image/svg+xml",
      );
      return svg.querySelector("image")?.getAttribute("href");
    })
  ).toMatch(/^data:image\/png;base64,/);
}

// Measured from the unchanged 3bbc88497 base at 1440x900, 100% text size.
// Order: collapse toggle, Back, Forward, Add project; x, y, width, height.
const baseHeaderRects = {
  200: [[12, 12, 28, 28], [48, 12, 28, 28], [80, 12, 28, 28], [
    159,
    12,
    28,
    28,
  ]],
  248: [[12, 12, 28, 28], [48, 12, 28, 28], [80, 12, 28, 28], [
    207,
    12,
    28,
    28,
  ]],
} as const;

async function headerStability(
  page: Page,
  resize: (width: number) => Promise<unknown>,
  info: TestInfo,
) {
  for (const width of [200, 248] as const) {
    await resize(width);
    await expect.poll(() =>
      page.locator(".otk-project-inbox").evaluate((el) =>
        el.getBoundingClientRect().width
      )
    ).toBe(width);
    const measured = await page.evaluate(() => {
      const box = (el: Element) =>
        el.getBoundingClientRect().toJSON() as DOMRect;
      const identity = document.querySelector(".otk-inbox-identity")!;
      const buttons = identity.querySelectorAll("nav button");
      const wordmark = identity.querySelector("strong")!;
      const text = document.createRange();
      text.selectNodeContents(wordmark);
      return {
        controls: [
          document.querySelector(".otk-corner-left")!,
          buttons[0],
          buttons[1],
          document.querySelector(".otk-add-project")!,
        ].map(box),
        mark: box(identity.querySelector("img")!),
        wordmark: box(wordmark),
        text: text.getBoundingClientRect().toJSON() as DOMRect,
      };
    });
    await info.attach(`header-controls-${width}`, {
      body: JSON.stringify(measured),
      contentType: "application/json",
    });
    for (const [index, control] of measured.controls.entries()) {
      for (
        const [axis, value] of [
          control.x,
          control.y,
          control.width,
          control.height,
        ].entries()
      ) {
        expect(
          Math.abs(value - baseHeaderRects[width][index][axis]),
          `base control ${index}, axis ${axis}, inbox ${width}`,
        ).toBeLessThanOrEqual(1);
      }
    }
    expect(measured.mark.width).toBe(16);
    expect(measured.mark.height).toBe(16);
    expect(measured.text.left).toBeGreaterThanOrEqual(measured.wordmark.left);
    expect(measured.text.right).toBeLessThanOrEqual(measured.wordmark.right);
    const historyGap = measured.mark.left - measured.controls[2].right;
    const markGap = measured.wordmark.left - measured.mark.right;
    expect(historyGap).toBe(width === 200 ? 0 : 8);
    expect(markGap).toBeGreaterThanOrEqual(2);
    if (width === 248) expect(markGap).toBe(8);
    const items = [...measured.controls, measured.mark, measured.wordmark];
    for (const [index, a] of items.entries()) {
      for (const b of items.slice(index + 1)) {
        expect(
          a.left < b.right && b.left < a.right && a.top < b.bottom &&
            b.top < a.bottom,
          `header overlap at inbox ${width}`,
        ).toBe(false);
      }
    }
  }
}

async function geometry(
  page: Page,
  collapsed: boolean,
  info: TestInfo,
  state: string,
) {
  const history = page.getByRole("navigation", { name: "Session history" });
  await expect(history.getByRole("button")).toHaveCount(2);
  const measured = await history.evaluate((nav) => {
    const rect = (el: Element) =>
      el.getBoundingClientRect().toJSON() as DOMRect;
    const button = Array.from(nav.querySelectorAll("button"), (el) => {
      const box = rect(el),
        icon = rect(
          el.querySelector<SVGPathElement>("svg > path")!.ownerSVGElement!,
        );
      return {
        box,
        gaps: [
          icon.left - box.left,
          icon.top - box.top,
          box.right - icon.right,
          box.bottom - icon.bottom,
        ],
      };
    });
    const rail = nav.closest(".otk-sidebar-rail")!;
    return {
      button,
      rail: rect(rail),
      header: rect(rail.querySelector(".otk-rail-header")!),
      brand: rect(rail.querySelector(".otk-inbox-brand strong")!),
      search: rect(rail.querySelector(".otk-inbox-search")!),
      toggle: rect(document.querySelector(".otk-corner-left")!),
    };
  });
  await info.attach(`geometry-${state}`, {
    body: JSON.stringify(measured),
    contentType: "application/json",
  });
  const { button: [back, forward], rail, header, brand, search, toggle } =
    measured;
  const near = (a: number, b: number) =>
    expect(Math.abs(a - b)).toBeLessThanOrEqual(1);
  for (const { box, gaps } of [back, forward]) {
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(5.5);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
    expect(box.left).toBeGreaterThanOrEqual(rail.left);
    expect(box.right).toBeLessThanOrEqual(rail.right);
    if (collapsed) {
      expect(box.top).toBeGreaterThanOrEqual(header.bottom);
      expect(box.bottom).toBeLessThan(search.top);
      near(box.left + box.width / 2, search.left + search.width / 2);
    } else {
      expect(box.left).toBeGreaterThan(toggle.right);
      expect(box.right).toBeLessThan(brand.left);
      expect(box.top).toBeGreaterThanOrEqual(header.top);
      expect(box.bottom).toBeLessThanOrEqual(header.bottom);
      near(box.top + box.height / 2, toggle.top + toggle.height / 2);
    }
  }
  if (collapsed) expect(back.box.bottom).toBeLessThan(forward.box.top);
  else expect(back.box.right).toBeLessThan(forward.box.left);
}

for (const [theme, id] of Object.entries(themes)) {
  test(
    `visual.history-buttons-${theme}`,
    { tag: ["@visual", "@contracts"] },
    async ({ isolatedState: state, page }, info) => {
      const failures = markRequests(page);
      await state.product("prefs.set", { key: "theme", value: id });
      await state.product("layout.patch", {
        leftCollapsed: false,
        rightCollapsed: false,
        rightView: "sessions",
      });
      const first = `${state.url}/#/local/tstv1-newest-root`;
      const second = `${state.url}/#/local/tstv1-atmosphera`;
      const history = page.getByRole("navigation", { name: "Session history" });
      const back = history.getByRole("button").first(),
        forward = history.getByRole("button").last();
      const shot = async (view: string) => {
        const name = `back-forward-${view}-${theme}`;
        const path = info.outputPath(`${name}.png`);
        await page.screenshot({ path, fullPage: true, animations: "disabled" });
        await info.attach(name, { path, contentType: "image/png" });
      };
      await page.goto(first);
      await expect(page.locator("html")).toHaveAttribute("data-otk-theme", id);
      await expect(page.locator('[data-crumb="tstv1-newest-root"]'))
        .toBeVisible();
      await expect(page.getByRole("button", { name: "Collapse projects" }))
        .toBeVisible();
      await branding(page, info);
      await headerStability(
        page,
        (width) => state.product("layout.patch", { leftWidth: width }),
        info,
      );
      await shot("expanded-fresh");
      await expect(back).toBeDisabled();
      await expect(forward).toBeDisabled();
      await geometry(page, false, info, "fresh");
      await page.goto(second);
      await expect(page.locator('[data-crumb="tstv1-atmosphera"]'))
        .toBeVisible();
      await expect(back).toHaveAttribute("data-state", "live");
      await back.hover();
      await geometry(page, false, info, "hover");
      await shot("expanded-hover");
      await back.click();
      await expect(page).toHaveURL(first);
      // Enter keyboard modality and move from the preceding corner toggle to the only
      // enabled history button, so this captures a real :focus-visible ring.
      await page.locator(".otk-corner-left").focus();
      await page.keyboard.press("Tab");
      await expect(forward).toBeFocused();
      await expect(forward.and(history.locator("button:focus-visible")))
        .toHaveCount(1);
      await geometry(page, false, info, "focus");
      await shot("expanded-focus");
      await forward.click();
      await expect(page).toHaveURL(second);
      await page.getByRole("button", { name: "Collapse projects" }).click();
      await expect(page.getByRole("button", { name: "Expand projects" }))
        .toBeVisible();
      await geometry(page, true, info, "collapsed");
      await expect(page.locator(".otk-inbox-mark")).toBeHidden();
      expect(failures).toEqual([]);
      await shot("collapsed");
    },
  );
}

for (const density of [2, 3]) {
  test.describe(`Workspace mark at ${density}x`, () => {
    test.use({ deviceScaleFactor: density });
    test(`visual.workspace-mark-density-${density}`, {
      tag: ["@visual", "@contracts"],
    }, async ({ isolatedState: state, page }, info) => {
      const failures = markRequests(page);
      await state.product("layout.patch", { leftCollapsed: false });
      await page.goto(`${state.url}/#/local/tstv1-newest-root`);
      await branding(page, info);
      expect(failures).toEqual([]);
    });
  });
}

test.describe("Workspace branding screenshots", () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  for (
    const [theme, id] of Object.entries(themes).filter(([theme]) =>
      theme !== "stone"
    )
  ) {
    test(`visual.workspace-mark-${theme}-1280`, {
      tag: ["@visual", "@contracts"],
    }, async ({ isolatedState: state, page }, info) => {
      const failures = markRequests(page);
      await state.product("prefs.set", { key: "theme", value: id });
      await state.product("layout.patch", {
        leftCollapsed: false,
        rightCollapsed: false,
        rightView: "sessions",
      });
      await page.goto(`${state.url}/#/local/tstv1-newest-root`);
      await branding(page, info);
      expect(failures).toEqual([]);
      const path = info.outputPath(`workspace-mark-${theme}-1280.png`);
      await page.screenshot({ path, fullPage: true, animations: "disabled" });
      await info.attach(`workspace-mark-${theme}-1280`, {
        path,
        contentType: "image/png",
      });
    });
  }
});
