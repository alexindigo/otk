// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../fixtures/evidence.ts";
import { scrollViewport, wheelViewport } from "../pages/transcript.ts";

test("messages.edge-wheel-settles-when-hover-contracts-the-owner", {
  tag: ["@messages", "@contracts", "@harness"],
}, async ({ page }) => {
  await page.setContent(`
    <div id="pane" style="width:200px;height:100px;overflow:auto">
      <div id="content" style="height:108px"></div>
    </div>
    <script>
      const pane = document.querySelector('#pane');
      pane.addEventListener('mouseenter', () => {
        pane.dataset.gapAtHover = String(pane.scrollHeight - pane.clientHeight);
        document.querySelector('#content').style.height = '100px';
      }, { once: true });
      pane.addEventListener('wheel', event => {
        if (event.isTrusted) {
          pane.dataset.wheelGap = String(pane.scrollHeight - pane.clientHeight);
        }
      });
      pane.addEventListener('scrollend', () => pane.dataset.scrollend = 'true');
    </script>
  `);
  const pane = page.locator("#pane");
  await scrollViewport(pane, true);
  await expect(pane).toHaveAttribute("data-gap-at-hover", "8");
  await expect(pane).toHaveAttribute("data-wheel-gap", "0");
  await expect(pane).not.toHaveAttribute("data-scrollend", "true");
});

test("messages.edge-wheel-rejects-a-nested-scrollend-with-an-owner-gap", {
  tag: ["@messages", "@contracts", "@harness"],
}, async ({ page }) => {
  await page.setContent(`
    <div id="pane" style="width:200px;height:100px;overflow:auto">
      <div id="nested" style="height:100px;overflow:auto;overscroll-behavior:contain">
        <div style="height:108px"></div>
      </div>
      <div style="height:8px"></div>
    </div>
    <script>
      const nested = document.querySelector('#nested');
      nested.addEventListener('scrollend', () => nested.dataset.scrollend = 'true');
    </script>
  `);
  const pane = page.locator("#pane");
  await expect(wheelViewport(pane, 8, undefined, "bottom")).rejects.toThrow(
    /Wheel to bottom: waiting for owner scrollend or live edge/,
  );
  await expect(page.locator("#nested")).toHaveAttribute(
    "data-scrollend",
    "true",
  );
  expect(
    await pane.evaluate((el) =>
      el.scrollHeight - el.clientHeight - el.scrollTop
    ),
  ).toBe(8);
});
