// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { recordToggle, revealAcquired } from "../../pages/transcript.ts";

test.use({ profile: "contract-messages-notices", deviceScaleFactor: 1.25 });
const tags = { tag: ["@messages", "@contracts"] };
const themes = ["otk-dark", "otk-light", "otk-light-stone"] as const;
const compaction = '.otk-boundary[data-phase="done"]';

test(
  "messages.boundary.geometry",
  tags,
  async ({ isolatedState: state, page }) => {
    await openSession(state, page, "tstv1-otk", {
      leftCollapsed: true,
      rightCollapsed: true,
    });
    const lines = page.locator(".otk-boundary-line");
    await expect(lines.first()).toBeVisible();
    for (const width of [1280, 900, 520]) {
      await page.setViewportSize({ width, height: 900 });
      for (const line of await lines.all()) {
        const plate = line.locator(".otk-boundary-plate");
        await plate.scrollIntoViewIfNeeded();
        for (const interaction of ["rest", "hover", "focus"] as const) {
          if (interaction === "hover") await plate.hover();
          if (interaction === "focus") {
            await plate.focus();
            await plate.press("Tab");
            await page.keyboard.press("Shift+Tab");
            await expect(plate).toBeFocused();
          }
          const deltas = await line.evaluate((line) => {
            const [leading, plate, trailing] = Array.from(
              line.children,
            ) as HTMLElement[];
            const [a, p, b, l] = [leading, plate, trailing, line].map((el) =>
              el.getBoundingClientRect()
            );
            const icon = plate.querySelector(".otk-disclosure-icon svg")!
              .getBoundingClientRect();
            const title = plate.querySelector(".otk-boundary-title")!;
            const left = icon.left - p.left;
            const right = p.right -
              plate.lastElementChild!.getBoundingClientRect().right;
            const style = getComputedStyle(plate);
            return {
              railWidth: Math.abs(a.width - b.width),
              railCenter: Math.max(
                Math.abs(a.top + a.height / 2 - p.top - p.height / 2),
                Math.abs(b.top + b.height / 2 - p.top - p.height / 2),
              ),
              plateCenter: Math.abs(
                p.left + p.width / 2 - l.left - l.width / 2,
              ),
              iconCenter: Math.abs(icon.top - p.top - (p.bottom - icon.bottom)),
              padding: Math.abs(
                parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
              ),
              nonzeroPadding: left > 0 && right > 0,
              singleLine: Math.abs(
                title.getBoundingClientRect().height -
                  parseFloat(getComputedStyle(title).lineHeight),
              ),
              nowrap: getComputedStyle(title).whiteSpace,
              minRail: a.width + .5 >=
                parseFloat(getComputedStyle(leading).minInlineSize),
            };
          });
          expect(deltas.nowrap).toBe("nowrap");
          expect(deltas.nonzeroPadding && deltas.minRail).toBe(true);
          expect(
            Math.max(
              deltas.railWidth,
              deltas.railCenter,
              deltas.plateCenter,
              deltas.iconCenter,
              deltas.padding,
              deltas.singleLine,
            ),
          ).toBeLessThanOrEqual(1);
        }
      }
    }
  },
);

test(
  "messages.boundary.tones",
  tags,
  async ({ isolatedState: state, page }) => {
    await openSession(state, page, "tstv1-otk", {
      leftCollapsed: true,
      rightCollapsed: true,
    });
    await expect(page.locator(compaction)).toHaveAttribute(
      "data-current",
      "true",
    );
    for (const theme of themes) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      for (
        const [selector, name] of [[compaction, "--otk-accent-text"], [
          '.otk-boundary[data-phase="notice"]',
          "--otk-fg-2",
        ]]
      ) {
        for (
          const title of await page.locator(`${selector} .otk-boundary-title`)
            .all()
        ) {
          expect(
            await title.evaluate((el, token) => {
              const css = getComputedStyle(el);
              const sample = document.createElement("span");
              sample.style.color = `var(${token})`;
              el.append(sample);
              const expected = getComputedStyle(sample).color;
              sample.remove();
              return css.color === expected;
            }, name),
          ).toBe(true);
        }
      }
    }
    const capture = process.env.OTK_BOUNDARY_CAPTURE_DIR;
    if (capture) {
      const move = '[data-native-record="opencode-v2/location-switched"]';
      if (await page.locator(move).count()) {
        for (
          const [width, size] of [[1056, "wide"], [600, "narrow"]] as const
        ) {
          await page.setViewportSize({ width, height: 800 });
          await revealAcquired(page, move);
          for (const [index, theme] of themes.entries()) {
            await state.product("prefs.set", { key: "theme", value: theme });
            await expect(page.locator("html")).toHaveAttribute(
              "data-otk-theme",
              theme,
            );
            await expect(page.locator(move)).toBeInViewport();
            await page.screenshot({
              path: `${capture}/move-${size}-${
                ["dark", "linen", "stone"][index]
              }.png`,
              fullPage: true,
            });
          }
        }
      }
    }
  },
);

test(
  "messages.boundary.disclosure",
  tags,
  async ({ isolatedState: state, page }) => {
    await openSession(state, page, "tstv1-otk");
    await revealAcquired(page, compaction);
    const row = page.locator(compaction);
    const plate = recordToggle(row);
    await expect(plate).toHaveAttribute("aria-expanded", "false");
    await plate.click();
    await expect(plate).toHaveAttribute("aria-expanded", "true");
    await expect(row.locator(".otk-boundary-body")).toBeVisible();
    await expect(row.getByRole("button", { name: "More", exact: true }))
      .toHaveCount(0);
    await expect(row.getByText("Recorded at", { exact: false })).toBeVisible();
    await expect(row.getByRole("button", { name: "Source", exact: true }))
      .toBeVisible();
    for (
      const [key, open] of [["Enter", "false"], ["ArrowRight", "true"], [
        "ArrowLeft",
        "false",
      ]]
    ) {
      await plate.press(key);
      await expect(plate).toHaveAttribute("aria-expanded", open);
      await expect(plate).toBeFocused();
    }
    await state.product("prefs.set", { key: "expandCompaction", value: true });
    await page.reload();
    await expect(plate).toHaveAttribute("aria-expanded", "true");
  },
);
