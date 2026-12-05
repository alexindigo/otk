// SPDX-License-Identifier: LGPL-3.0-only
import { expect, type Page } from "@playwright/test";

const settingsName = "Next message settings";
export const liveButtons = "button:visible:not([inert] *, [hidden] *)";

/** Resolve the in-flow slot and, when folded, its own native popover. */
export async function composerSettings(
  page: Page,
  names = ["Agent", "Model", "Variant"],
) {
  const frame = page.locator(".otk-composer:visible:not([inert] *)");
  const toolbar = frame.locator(".otk-prompt-actions");
  const fit = toolbar.locator(":scope > .otk-overflow-row");
  // Like the composer-fold contract, use the inert face only for intrinsic
  // sizing. It must never stand in for a rendered, interactive control.
  const geometry = () =>
    fit.evaluate((el) => {
      const span = el.getBoundingClientRect().width;
      const gap = parseFloat(getComputedStyle(el).columnGap);
      const required = (selector: string) => {
        const items = Array.from(el.querySelectorAll(selector));
        return items.reduce(
          (width, item) => width + item.getBoundingClientRect().width,
          (items.length - 1) * gap,
        );
      };
      const full = required(
        ":scope > .otk-overflow-measure > span:not(:last-child)",
      );
      const compact = required(":scope > .otk-overflow-compact-measure > span");
      return {
        span,
        full,
        compact,
        face: el.querySelector(".otk-overflow-measure .otk-prompt-context")!
          .getBoundingClientRect().width,
        mode: el.getAttribute("data-fit-mode"),
        expected: full <= span
          ? "full"
          : compact <= span
          ? "compact"
          : "collapsed",
      };
    });
  await expect.poll(async () => {
    const { mode, expected } = await geometry();
    return mode === expected ? [] : [{ mode, expected }];
  }, {
    message: "Composer must show full settings when they fit, or fold them",
  })
    .toEqual([]);
  const { mode } = await geometry();
  const slot = fit.locator(
    '[data-overflow-key="settings"]:not([inert], [hidden])',
  );
  const inline = slot.getByRole("group", { name: settingsName, exact: true })
    .and(slot.locator(".otk-prompt-context:not([popover] *)"));
  const trigger = slot.getByRole("button", { name: settingsName, exact: true });
  let group = inline;
  if (mode === "full") {
    await expect(trigger).toHaveCount(0);
  } else {
    await expect(inline).toHaveCount(0);
    await expect(trigger).toBeVisible();
    const target = await trigger.getAttribute("popovertarget");
    expect(target).toBeTruthy();
    if (await trigger.getAttribute("aria-expanded") !== "true") {
      await trigger.click();
    }
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    group = page.locator(`[id="${target}"]:popover-open`).getByRole("group", {
      name: settingsName,
      exact: true,
    });
  }
  await expect(group).toBeVisible();
  const pickers = names.map((label) =>
    group.getByRole("button", { name: new RegExp(`^${label}:`) })
  );
  for (const picker of pickers) await expect(picker).toBeVisible();
  return {
    frame,
    toolbar,
    group,
    pickers,
    mode,
    geometry,
    async close() {
      const expanded = trigger.and(slot.locator('[aria-expanded="true"]'));
      if (mode === "full" || !await expanded.count()) return;
      await page.keyboard.press("Escape");
      await expect(expanded).toHaveCount(0);
    },
  };
}
