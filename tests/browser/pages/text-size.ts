// SPDX-License-Identifier: LGPL-3.0-only
import { expect, type Page } from "@playwright/test";
import type { TestState } from "../fixtures/test-state.ts";

/** Set the origin's stored size without remounting the surface under measurement.
 * The app receives a real storage event from a second document in this profile.
 */
export async function setTextSize(state: TestState, page: Page, value: string) {
  const writer = await page.context().newPage();
  const url = new URL("/browser-text-size-fixture", state.url).href;
  try {
    await writer.route(
      url,
      (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await writer.goto(url);
    await writer.evaluate(
      (size) => localStorage.setItem("otk.textSize", size),
      value,
    );
  } finally {
    await writer.close();
  }
  if (page.url().startsWith(state.url)) {
    await expect(page.locator("html")).toHaveCSS(
      "--otk-scale",
      String(Number(value) / 100),
    );
  }
}
