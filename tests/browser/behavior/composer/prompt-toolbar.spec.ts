// SPDX-License-Identifier: LGPL-3.0-only
import { setTextSize } from "../../pages/text-size.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt, settledNativeReply } from "../../pages/transcript.ts";

test.use({ profile: "composer-pickers" });

test("composer.prompt-toolbar-keeps-controls-in-separate-tracks", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await state.product("layout.patch", {
    leftCollapsed: false,
    rightCollapsed: false,
    leftWidth: 250,
    rightWidth: 298,
  });
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Prompt toolbar geometry",
  });
  await openSession(state, page, session.id);
  const input = page.getByRole("textbox", { name: "Prompt", exact: true });
  await expect(input).toBeVisible();
  await page.locator(".otk-model-picker > button").click();
  await page.locator(
    `.otk-model-picker [data-picker-key='["fake2","scripted"]'] .otk-picker-option`,
  ).click();
  const toolbar = page.locator(".otk-prompt-actions");
  await expect(
    page.locator(".otk-prompt-corner").getByRole("button", {
      name: "Edit prompt",
    }),
  ).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Variant:", exact: false }))
    .toBeVisible();
  for (const [width, scale] of [[900, "125"], [1280, "100"]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await setTextSize(state, page, scale);
    await expect.poll(() =>
      page.locator("html").evaluate((html) =>
        Number(getComputedStyle(html).getPropertyValue("--otk-scale"))
      )
    ).toBe(Number(scale) / 100);
    if (width === 900) {
      // D74 / WL3: the right panel no longer squeezes a live conversation at
      // this width. Use the expanded projects column to exercise the fold.
      await page.getByRole("button", {
        name: "Back to conversation",
        exact: true,
      })
        .click();
      await state.product("layout.patch", { leftWidth: 360 });
      await expect(page.locator(".otk-project-inbox")).toHaveCSS(
        "width",
        "360px",
      );
    } else {
      await state.product("layout.patch", {
        leftWidth: 250,
        rightCollapsed: false,
      });
      await expect(page.getByRole("separator", { name: "Right panel width" }))
        .toBeVisible();
    }
    await page.evaluate(() => document.fonts.ready);
    await expect.poll(() =>
      toolbar.evaluate((row) => {
        const bounds = row.getBoundingClientRect();
        const style = getComputedStyle(row);
        const controls = Array.from(row.querySelectorAll("button")).filter(
          (button) =>
            !button.closest("[inert], [popover]") &&
            button.getClientRects().length > 0,
        );
        const names = controls.map((b) => b.getAttribute("aria-label") ?? "");
        const rects = controls.map((button) => button.getBoundingClientRect());
        const errors: string[] = [];
        for (const action of ["Attach files", "Open terminal"]) {
          if (!names.includes(action)) errors.push(`Missing ${action}`);
        }
        const primary = row.querySelectorAll<HTMLButtonElement>(
          "[data-primary-action]",
        );
        if (
          primary.length !== 1 || !controls.includes(primary[0]) ||
          primary[0].getAttribute("aria-label") !== "Send"
        ) {
          errors.push("Expected one visible Send primary action");
        }
        for (const [i, box] of rects.entries()) {
          if (
            box.width === 0 || box.left < bounds.left - 0.5 ||
            box.right > bounds.right + 0.5
          ) {
            errors.push(`${names[i]} is outside the toolbar`);
          }
          for (const icon of Array.from(controls[i].querySelectorAll("svg"))) {
            const artwork = icon.getBoundingClientRect();
            if (
              artwork.left < box.left - 0.5 || artwork.right > box.right + 0.5
            ) {
              errors.push(`${names[i]} artwork spills out of its control`);
            }
          }
          for (const [j, other] of rects.entries()) {
            if (
              j > i && box.left < other.right && other.left < box.right &&
              box.top < other.bottom && other.top < box.bottom
            ) {
              errors.push(`${names[i]} intersects ${names[j]}`);
            }
          }
        }
        const contentRight = bounds.right - parseFloat(style.paddingRight) -
          parseFloat(style.borderRightWidth);
        const trailing = row.querySelector(".otk-prompt-send-slot");
        if (
          !trailing ||
          Math.abs(trailing.getBoundingClientRect().right - contentRight) > 0.5
        ) {
          errors.push(
            "Trailing actions are not flush with the toolbar content",
          );
        }
        return errors;
      }), { message: `${width}px at ${scale}%` }).toEqual([]);
    const settings = toolbar.getByRole("group", {
      name: "Next message settings",
    });
    await expect(settings).toBeVisible();
    if (width === 900) {
      const variant = settings.getByRole("button", {
        name: "Variant: Default",
      });
      await variant.click();
      await page.getByRole("option", { name: "Low" }).click();
      await expect(input).toBeFocused();
      // The direct command still opens the same picker in the constrained row.
      await page.keyboard.press("Control+'");
      const search = page.getByPlaceholder("Search models...");
      await expect(search).toBeFocused();
      await page.keyboard.press("Escape");
    } else {
      await expect(toolbar.getByRole("button", { name: "Variant: Low" }))
        .toBeVisible();
    }
  }
});

test.describe("approved full toolbar", () => {
  // Use the short, variant-capable model so the full row fits at both widths.
  test.use({ profile: "composer-selection" });
  for (const width of [1280, 800]) {
    test(`composer.prompt-toolbar-approved-order-at-${width}`, {
      tag: ["@composer", "@isolated"],
    }, async ({ isolatedState: state, page }, info) => {
      // Approved full row: plans/composer-corner/plan.md section 1, corroborated by
      // 2026-11-29_1333_2-190-caret.png. D44 places Stop just before Send.
      await page.setViewportSize({ width, height: 800 });
      await state.product("prefs.set", { key: "theme", value: "otk-dark" });
      const { id } = await state.native<{ id: string }>("/session", "POST", {
        title: "Review the release checklist",
      });
      await openSession(state, page, id, {
        leftCollapsed: true,
        rightCollapsed: true,
      });
      const toolbar = page.locator(".otk-prompt-actions");
      const input = page.getByRole("textbox", { name: "Prompt", exact: true });
      const steer = toolbar.getByRole("button", { name: "Steer", exact: true });
      const stop = toolbar.locator('button[data-action="stop"]');
      const primary = toolbar.locator("[data-primary-action]");
      await toolbar.getByRole("button", { name: /^Model:/ }).click();
      await page.locator(
        `.otk-model-picker [data-picker-key='["selected","chosen"]'] .otk-picker-option`,
      ).click();
      await expect(toolbar.getByRole("button", { name: /^Variant:/ }))
        .toBeVisible();
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        "otk-dark",
      );
      await page.evaluate(() => document.fonts.ready);
      const model = toolbar.getByRole("button", { name: /^Model:/ });
      const provider = model.locator(".otk-composer-provider");
      const modelName = model.locator(".otk-composer-model-name");
      await expect(provider).toHaveText("Chosen provider");
      await expect(modelName).toHaveText("Chosen model");
      const weight = (label: typeof provider) =>
        label.evaluate((node) => Number(getComputedStyle(node).fontWeight));
      expect(await weight(modelName)).toBeGreaterThan(await weight(provider));
      await expect(
        toolbar.getByRole("button", { name: /^Agent:/ })
          .locator(".otk-control-accessory svg"),
      ).toBeVisible();
      await expect(model.locator(".otk-control-accessory svg")).toBeVisible();
      await expect(
        toolbar.getByRole("button", { name: /^Variant:/ })
          .locator(".otk-control-accessory svg"),
      ).toBeVisible();

      const order = (hasStop: boolean) => [
        "Auto-approve",
        "Agent",
        "Model",
        "Variant",
        "Attach files",
        "Open terminal",
        ...(hasStop ? ["Stop"] : []),
        "Send",
      ];
      const geometry = () =>
        toolbar.evaluate((row) => {
          const controls = Array.from(row.querySelectorAll("button")).filter((
            button,
          ) =>
            !button.closest("[inert], [popover]") &&
            button.checkVisibility({ checkVisibilityCSS: true })
          ).map((button) => {
            const label = button.getAttribute("aria-label") ??
              button.textContent?.trim();
            return {
              name: label?.split(":", 1)[0],
              rect: button.getBoundingClientRect().toJSON() as DOMRect,
            };
          });
          return {
            controls,
            row: row.getBoundingClientRect().toJSON() as DOMRect,
            gap: parseFloat(getComputedStyle(row).columnGap),
          };
        });
      const checkOrder = async (hasStop: boolean) => {
        await expect(primary).toHaveCount(1);
        await expect(primary).toHaveAccessibleName("Send");
        await expect(steer).toHaveCount(0);
        await expect(stop).toHaveCount(hasStop ? 1 : 0);
        await expect(toolbar.locator(".otk-composer-stop-slot")).toBeAttached();
        const expected = order(hasStop);
        await expect.poll(
          async () => (await geometry()).controls.map(({ name }) => name),
          { message: "Approved toolbar DOM order" },
        ).toEqual(expected);
        const { controls, row, gap } = await geometry();
        expect(
          [...controls].sort((a, b) => a.rect.left - b.rect.left).map((
            { name },
          ) => name),
          "Approved toolbar visual order",
        ).toEqual(expected);
        const send = controls.at(-1)!.rect;
        const center = (rect: DOMRect) => rect.top + rect.height / 2;
        for (const [i, { name, rect }] of controls.entries()) {
          expect(rect.width, `${name} is not clipped to zero`).toBeGreaterThan(
            0,
          );
          expect(
            Math.abs(center(rect) - center(send)),
            `${name} row centerline`,
          )
            .toBeLessThanOrEqual(0.5);
          if (i > 0) {
            expect(rect.left, `${name} does not overlap`)
              .toBeGreaterThanOrEqual(
                controls[i - 1].rect.right - 0.5,
              );
          }
        }
        expect(Math.abs(controls[0].rect.left - row.left)).toBeLessThanOrEqual(
          0.5,
        );
        expect(Math.abs(send.right - row.right)).toBeLessThanOrEqual(0.5);
        expect(
          controls[4].rect.left - controls[3].rect.right,
          "flexible middle gap",
        )
          .toBeGreaterThan(2 * gap);
        expect(controls[5].rect.left - controls[4].rect.right, "adjacent tools")
          .toBeCloseTo(gap, 1);
        return send;
      };
      await checkOrder(false);

      const canSteer = state.controller.info!.version === "2.2.6";
      const first = "Prepare the release checklist.";
      const answer = "The checklist is ready.";
      const held = await state.controller.call<{ gate: string }>(
        "queueScript",
        {
          lease: state.lease.lease,
          target: "selected",
          chunks: [answer],
          gate: "held",
        },
      );
      const capture = async (name: string) => {
        if (width === 1280 && canSteer) {
          await page.screenshot({
            path: info.outputPath(`composer-dark-${name}.png`),
            fullPage: true,
            animations: "disabled",
          });
        }
      };
      let active: DOMRect;
      try {
        await prompt(page, first);
        await expect.poll(async () => {
          const { selectedRequests } = await state.observe<{
            selectedRequests: unknown[];
          }>({ fields: ["selectedRequests"] });
          return receivedPrompt(selectedRequests, first);
        }, { timeout: 30_000, message: "Provider received the held turn" })
          .toBe(true);
        await expect(stop).toBeEnabled();
        await expect(primary).toBeDisabled();
        await checkOrder(true);
        await input.fill("Also check the rollback instructions.");
        await expect(primary).toBeEnabled();
        active = await checkOrder(true);
        await capture("send-and-stop");
      } finally {
        await state.release(held.gate);
      }
      await settledNativeReply(state, id, answer);
      await expect(page.getByText(answer, { exact: true })).toBeVisible();
      const idle = await checkOrder(false);
      for (const key of ["x", "y", "width", "height"] as const) {
        expect(Math.abs(idle[key] - active[key]), `Send ${key} stays fixed`)
          .toBeLessThanOrEqual(0.5);
      }
      await capture("idle");
    });
  }
});
