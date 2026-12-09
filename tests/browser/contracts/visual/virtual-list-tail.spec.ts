// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({ profile: "contract-visual-styles" });

test(
  "visual.virtual-list-tail-paints-before-its-late-measurement",
  { tag: ["@visual", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    await page.addInitScript(() => {
      const NativeObserver = ResizeObserver;
      let markHeld!: (height: number) => void;
      const held = new Promise<number>((resolve) => markHeld = resolve);
      const deliveries: (() => void)[] = [];
      let holding = true;
      globalThis.ResizeObserver = class extends NativeObserver {
        constructor(callback: ResizeObserverCallback) {
          super((entries, observer) => {
            const ready = entries.filter((entry) => {
              if (
                !holding || entry.contentRect.height === 0 ||
                !entry.target.matches('[data-virtual-key="tail"]')
              ) return true;
              deliveries.push(() => callback([entry], observer));
              markHeld(entry.contentRect.height);
              return false;
            });
            if (ready.length) callback(ready, observer);
          });
        }
      };
      Object.assign(globalThis, {
        tailMeasurement: {
          held,
          release() {
            holding = false;
            for (const deliver of deliveries.splice(0)) deliver();
          },
        },
      });
    });
    await page.goto(state.url + "/?scene=virtual-list-focus&late-tail");
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    const viewport = page.getByRole("region", { name: "Tail viewport" });
    const list = viewport.getByRole("list", { name: "Tail rows" });
    const head = list.locator('[data-virtual-key="one"]');
    const tail = list.locator('[data-virtual-key="tail"]');

    await expect(viewport).toHaveAttribute("data-settled-top", "0");
    await expect(head).toBeVisible();
    await viewport.evaluate((el) => el.scrollTop = el.scrollHeight);
    await expect(viewport).toHaveAttribute("data-settled-top", "192");
    await expect(head).toHaveCount(0);
    const original = await tail.elementHandle();
    expect(
      await original.evaluate((el) => {
        const row = el.getBoundingClientRect();
        const root = el.closest('[role="region"]')!.getBoundingClientRect();
        return { height: row.height, offset: row.top - root.top };
      }),
    ).toEqual({ height: 0, offset: 0 });

    try {
      await page.getByRole("button", { name: "Fill tail" }).click();
      expect(await page.evaluate("tailMeasurement.held")).toBe(32);
      // Bring the preceding row back into demand without moving the grown tail
      // outside the viewport. Its positive resize is still behind the gate.
      await viewport.evaluate((el) => el.scrollTop -= 16);
      await expect(list.getByText("six", { exact: true })).toBeVisible();

      const paint = await original.evaluate((el) => {
        const text = el.firstElementChild;
        if (!el.isConnected || !text) return { attached: el.isConnected };
        const range = document.createRange();
        range.selectNodeContents(text);
        const { x, y, width, height } = range.getBoundingClientRect();
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        return {
          attached: true,
          text: width > 0 && height > 0 && text.contains(hit)
            ? text.textContent
            : undefined,
        };
      });
      expect.soft(paint.attached, "original tail stays attached").toBe(true);
      expect.soft(paint.text, "tail text paints before measurement release")
        .toBe("Late tail content");
    } finally {
      await page.evaluate("tailMeasurement.release()");
    }

    await viewport.evaluate((el) => el.scrollTop = 0);
    await expect(head).toBeVisible();
    await expect(tail).toHaveCount(0);
    await expect(list).toHaveAttribute("data-acquired-count", "7");
  },
);
