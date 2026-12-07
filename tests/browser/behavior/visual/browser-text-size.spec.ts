// SPDX-License-Identifier: LGPL-3.0-only
import { type Page } from "@playwright/test";
import { expect, test } from "../../fixtures/evidence.ts";
import { wire } from "../../fixtures/wire.ts";

function choice(page: Page, size: string) {
  return page.getByRole("group", { name: "Text size", exact: true })
    .getByRole("button", { name: `${size}%`, exact: true });
}

async function settings(page: Page) {
  await page.locator(".otk-settings-entry").click();
  await expect(choice(page, "100")).toBeVisible();
}

function scale(page: Page) {
  return page.locator("html").evaluate((root) =>
    getComputedStyle(root).getPropertyValue("--otk-scale").trim()
  );
}

test("visual.browser-text-size-isolates-contexts", {
  tag: ["@visual", "@text-size", "@menus"],
}, async ({ state, page, browser }) => {
  const other = await (await state.newContext(browser)).newPage();
  await Promise.all([page.goto(state.url), other.goto(state.url)]);
  await Promise.all([settings(page), settings(other)]);
  await choice(page, "90").click();
  await expect(choice(page, "90")).toHaveAttribute("aria-pressed", "true");
  await choice(other, "125").click();
  await expect(choice(other, "125")).toHaveAttribute("aria-pressed", "true");
  await Promise.all([page.reload(), other.reload()]);
  expect(await scale(page)).toBe("0.9");
  expect(await scale(other)).toBe("1.25");
});

test("visual.browser-text-size-applies-without-server", {
  tag: ["@visual", "@text-size", "@menus"],
}, async ({ state, page }) => {
  const ws = await wire(page);
  ws.hold((frame, request) =>
    frame.t === "prefs" || request?.method === "prefs.set"
  );
  await page.goto(state.url);
  await settings(page);
  const size = choice(page, "125");
  await size.evaluate((button) => {
    globalThis.addEventListener("click", () => {
      button.setAttribute(
        "data-scale-at-click",
        getComputedStyle(document.documentElement)
          .getPropertyValue("--otk-scale").trim(),
      );
    }, { once: true });
  });
  await size.click();
  await expect(size).toHaveAttribute("data-scale-at-click", "1.25");
  await expect(size).toHaveAttribute("aria-pressed", "true");
  expect(ws.sent.some(({ frame }) => frame.method === "prefs.set")).toBe(false);
});

test("visual.browser-text-size-persists-before-shell-paint", {
  tag: ["@visual", "@text-size", "@menus"],
}, async ({ state, page }) => {
  const firstShellScale = "data-first-shell-scale";
  await page.addInitScript((marker) => {
    new MutationObserver((_, observer) => {
      if (!document.querySelector("#app > *")) return;
      const root = document.documentElement;
      root.setAttribute(
        marker,
        getComputedStyle(root).getPropertyValue("--otk-scale").trim(),
      );
      observer.disconnect();
    }).observe(document, { childList: true, subtree: true });
  }, firstShellScale);
  await page.goto(state.url);
  await settings(page);
  await choice(page, "110").click();
  await expect(choice(page, "110")).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute(firstShellScale, "1.1");
  await settings(page);
  await expect(choice(page, "110")).toHaveAttribute("aria-pressed", "true");
});

test("visual.browser-text-size-adopts-upgrade-seed-once", {
  tag: ["@visual", "@text-size", "@menus"],
}, async ({ state, page }) => {
  // The persisted-server half of this contract is covered by prefs_test.ts.
  let legacy = "125";
  await page.route(`${state.url}/`, async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      /(<script type="application\/json" id="otk-bootstrap">)\{/,
      `$1{"legacyTextSize":"${legacy}",`,
    );
    await route.fulfill({ response, body });
  });
  await page.goto(state.url);
  await settings(page);
  await expect(choice(page, "125")).toHaveAttribute("aria-pressed", "true");
  legacy = "90";
  await page.reload();
  await settings(page);
  await expect(choice(page, "125")).toHaveAttribute("aria-pressed", "true");
  await choice(page, "110").click();
  await page.reload();
  await settings(page);
  await expect(choice(page, "110")).toHaveAttribute("aria-pressed", "true");
});

test("visual.browser-text-size-falls-back-when-storage-is-blocked", {
  tag: ["@visual", "@text-size", "@menus"],
}, async ({ state, page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw new DOMException("Storage is blocked", "SecurityError");
      },
    });
  });
  await page.goto(state.url);
  await expect(page.getByText(
    /Browser storage is unavailable; Text size only applies to this page until reload/,
  )).toBeVisible();
  await settings(page);
  await expect(choice(page, "100")).toHaveAttribute("aria-pressed", "true");
  await choice(page, "125").click();
  await expect(choice(page, "125")).toHaveAttribute("aria-pressed", "true");
  expect(await scale(page)).toBe("1.25");
  await page.reload();
  expect(await scale(page)).toBe("1");
});
