// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import { chips, prompt, upload } from "../../pages/composer.ts";

test("composer.pill-thumbnail-containment", {
  tag: ["@composer", "@visual"],
}, async ({ state, page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Pill thumbnail geometry",
  });
  await state.product("prefs.set", { key: "animationsOff", value: true });
  await openSession(state, page, session.id);

  const [tallBytes, wideBytes] = await page.evaluate(() => {
    const png = (width: number, height: number, fill: string) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, width, height);
      return canvas.toDataURL("image/png").split(",")[1];
    };
    return [png(40, 400, "#4c7a96"), png(400, 40, "#8f6a44")];
  });

  await upload(page, [
    { name: "tall.png", bytes: tallBytes, mime: "image/png" },
    { name: "wide.png", bytes: wideBytes, mime: "image/png" },
  ]);

  const pills = chips(page);
  await expect(pills).toHaveCount(2);
  await expect.poll(() =>
    pills.locator("img").evaluateAll((nodes) =>
      nodes.map((node) => {
        const image = node as HTMLImageElement;
        return {
          complete: image.complete,
          width: image.naturalWidth,
          height: image.naturalHeight,
        };
      })
    )
  ).toEqual([
    { complete: true, width: 40, height: 400 },
    { complete: true, width: 400, height: 40 },
  ]);
  await expect(prompt(page)).toBeVisible();

  const measurements = await page.evaluate(() => {
    const rect = (el: Element) => {
      const box = el.getBoundingClientRect();
      return {
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        left: box.left,
        width: box.width,
        height: box.height,
      };
    };
    const input = rect(document.querySelector(".otk-prompt-input")!);
    const pills = Array.from(
      document.querySelectorAll(".otk-prompt-pill"),
      (pill) => {
        const slot = pill.querySelector(
          ".otk-prompt-pill-slot.otk-prompt-pill-lead",
        )!;
        const img = slot.querySelector("img")!;
        return {
          pill: rect(pill),
          slot: rect(slot),
          img: rect(img),
        };
      },
    );
    return { input, pills };
  });

  const overlaps = (
    a: { top: number; right: number; bottom: number; left: number },
    b: { top: number; right: number; bottom: number; left: number },
  ) =>
    a.left < b.right - 0.5 &&
    a.right > b.left + 0.5 &&
    a.top < b.bottom - 0.5 &&
    a.bottom > b.top + 0.5;

  expect(measurements.pills).toHaveLength(2);
  for (const { pill, slot, img } of measurements.pills) {
    expect(slot.width).toBeGreaterThan(0);
    expect(slot.height).toBeGreaterThan(0);
    expect(Math.abs(slot.width - slot.height)).toBeLessThanOrEqual(0.5);

    expect(img.top).toBeGreaterThanOrEqual(slot.top - 0.5);
    expect(img.bottom).toBeLessThanOrEqual(slot.bottom + 0.5);
    expect(img.left).toBeGreaterThanOrEqual(slot.left - 0.5);
    expect(img.right).toBeLessThanOrEqual(slot.right + 0.5);

    expect(img.top).toBeGreaterThanOrEqual(pill.top - 0.5);
    expect(img.bottom).toBeLessThanOrEqual(pill.bottom + 0.5);
    expect(img.left).toBeGreaterThanOrEqual(pill.left - 0.5);
    expect(img.right).toBeLessThanOrEqual(pill.right + 0.5);

    expect(overlaps(slot, measurements.input)).toBe(false);
    expect(overlaps(img, measurements.input)).toBe(false);
  }
});
