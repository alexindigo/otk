// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";

test.use({ profile: "contract-core" });
test("transport.providers-absent", {
  tag: ["@transport", "@contracts", "@isolated"],
}, async ({ isolatedState, page }) => {
  const frames = await wire(page);
  await page.goto(isolatedState.url);
  await expect.poll(() => frames.received.some((f) => f.t === "welcome"))
    .toBe(true);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("region", { name: "Settings", exact: true }))
    .toBeVisible();
  await expect(page.getByRole("region", { name: "Providers", exact: true }))
    .toHaveCount(0);
  expect(
    frames.sent.some(({ frame }) =>
      frame.t === "request" && frame.method?.startsWith("providers.")
    ),
  ).toBe(false);
});
