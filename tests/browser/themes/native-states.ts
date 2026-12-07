// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { TestState } from "../fixtures/test-state.ts";
import { menuGeometry } from "./overlays.ts";
import { cssLength } from "../pages/css-length.ts";
import { expectOtkNotice } from "../pages/otk-notice.ts";
export async function nativeStates({
  state,
  page,
  themes,
  native,
  paint,
  shot,
}: {
  state: TestState;
  page: Page;
  themes: { id: string }[];
  native: { url: string; automaticID: string; emptyID: string };
  paint(theme: { id: string }): Promise<void>;
  shot(name: string): Promise<void>;
}) {
  await test.step("9/native-automatic-and-activity-states", async () => {
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      sessionID: "tstv1-native-auto",
      action: "hold",
    });
    await page.goto(native.url + "/#/local/" + native.automaticID);
    await expect.poll(async () =>
      (await state.observe<{ native: { automaticReplying: boolean } }>()).native
        .automaticReplying
    ).toBe(true);
    // 9937b571 keeps policy on the shield and retained records, not a transient
    // composer paragraph. The held native reply and shield below still prove it.
    await expect(page.locator(".otk-auto-approving")).toHaveCount(0);
    for (const theme of themes) {
      await paint(theme);
      await expect(
        page.locator(
          ".otk-permission-dock,.otk-status-light[data-state=blocked]",
        ),
      ).toHaveCount(0);
      await expect(page.locator(".otk-composer")).toBeVisible();
      const toggle = page.locator(".otk-auto-approve-toggle");
      await expect(toggle).toHaveAttribute("aria-pressed", "true");
      expect(
        await toggle.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return [
            r.width,
            r.height,
            el.getAttribute("aria-label"),
            !!el.querySelector("svg"),
          ];
        }),
      ).toEqual([28, 28, "Auto-approve", true]);
      const mark = page.locator(
        `[data-session="${native.automaticID}"] .otk-auto-mark`,
      );
      await expect(mark).toHaveCount(0);
      await shot(`native-auto-pending-${theme.id}`);
    }
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      sessionID: "tstv1-native-auto",
      action: "release",
    });
    await expect(page.locator('[data-role="assistant"] .otk-text'))
      .toContainText(
        "Quiet automatic reply completed",
      );
    await page.getByRole("tab", { name: "Activity", exact: true }).click();
    await expect(page.locator(".otk-permission-activity")).toContainText(
      "quiet-auto.txt",
    );
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      sessionID: "tstv1-native-auto",
      action: "fail",
    });
    await page.reload();
    for (const theme of themes) {
      await paint(theme);
      await expect(page.locator(".otk-permission-activity")).toContainText(
        "Reply started; outcome not confirmed",
      );
      await expect(page.locator(".otk-permission-activity")).not.toContainText(
        "Stored failure fixture",
      );
      // Record-owned status labels are valid; the ready journal has no
      // remaining pane-level loading status.
      await expect(page.locator(
        ".otk-permission-activity [role=status]:not([aria-hidden=true],[data-activity] *)",
      )).toHaveCount(0);
      await shot(`native-auto-activity-${theme.id}`);
    }
    // Sidebar measurements own the Sessions projection, never the Activity
    // projection deliberately left by the persisted activity scenes above.
    await page.getByRole("tab", { name: "Sessions", exact: true }).click();
    await expect(page.locator(`[data-session="${native.automaticID}"]`))
      .toBeVisible();
    for (const enabled of [false, true]) {
      await page.locator(".otk-auto-approve-toggle").click();
      await page.getByRole("menuitem", {
        name: enabled ? "Auto-accept" : "Always ask",
        exact: true,
      }).click();
      await expect(page.locator(".otk-auto-approve-toggle")).toHaveAttribute(
        "aria-pressed",
        String(enabled),
      );
      for (const theme of themes) {
        await paint(theme);
        await page.locator(`[data-session="${native.automaticID}"]`).click({
          button: "right",
        });
        await menuGeometry(page);
        await shot(`native-auto-menu-${enabled}-${theme.id}`);
        await page.keyboard.press("Escape");
      }
    }
    const reply = page.locator('[data-role="assistant"]').filter({
      hasText: "Quiet automatic reply completed",
    });
    const usage = reply.locator(".otk-turn-usage :popover-open");
    for (const theme of themes) {
      await paint(theme);
      // As in the usage matrix, CDP capture and theme changes can dismiss
      // a preview. Acquire the same native reply through its real context
      // action for each frame, not a still-mounted or stale ledger.
      await reply.locator(".otk-text").click({ button: "right" });
      await page.locator(':popover-open [data-context-command="reply.usage"]')
        .click();
      await expect(usage.locator(".otk-usage-breakdown tbody tr").first())
        .toBeVisible();
      await shot(`native-reply-usage-${theme.id}`);
      if (await usage.isVisible()) await page.keyboard.press("Escape");
      await expect(usage).toHaveCount(0);
    }
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      sessionID: "tstv1-native-interrupt",
      action: "hold",
    });
    await page.goto(native.url + "/#/local/" + native.emptyID);
    await expect(page.locator("[data-role=assistant] .otk-text")).toContainText(
      "continuing",
    );
    await page.keyboard.press("Escape");
    for (const theme of themes) {
      await paint(theme);
      await expect(page.locator("[data-interrupt-confirmation]"))
        .toHaveAccessibleDescription(/Esc again to interrupt/);
      await shot(`native-interrupt-confirmation-${theme.id}`);
    }
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-role=assistant] .otk-message-footer"))
      .toContainText(
        "interrupted",
      );
    for (const theme of themes) {
      await paint(theme);
      // An interruption is terminal evidence acknowledged by this open view.
      const marker = page.locator(
        `[data-session="${native.emptyID}"] .otk-status-light[data-state=none]`,
      );
      await expect(marker).toBeVisible();
      expect(
        await marker.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return [
            r.width,
            Math.abs(r.width - r.height),
            getComputedStyle(el.querySelector(".otk-lamp-body")!).borderRadius,
          ];
        }),
      ).toEqual([await cssLength(marker, "--lamp-size"), 0, "50%"]);
      await shot(`native-interrupted-marker-${theme.id}`);
    }
  });
  await test.step("9/native-fork-notification", async () => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const source = new URL(`/#/local/${native.automaticID}`, native.url);
    const reply = page.locator('[data-role="assistant"] .otk-text').filter({
      hasText: "Quiet automatic reply completed",
    });
    for (const theme of themes) {
      await page.goto(source.href);
      await paint(theme);
      await reply.click({ button: "right" });
      await page.locator(':popover-open [data-context-command="reply.fork"]')
        .click();
      await page.getByRole("dialog", { name: "Fork session?", exact: true })
        .getByRole("button", { name: "Fork", exact: true }).click();
      await page.waitForURL((url) =>
        url.origin === source.origin && /^#\/local\/[^/]+$/.test(url.hash) &&
        url.hash !== source.hash
      );

      // 2.264: the shared-files reason is already visible; hold the timed
      // card on its dismiss control rather than opening redundant Details.
      const { card, close, trigger } = await expectOtkNotice(page, {
        title: 'Forked from "Quiet automatic session"',
        kind: "info",
        lifetime: "timed",
      });
      await close.focus();
      await expect(card.getByText("Files are shared with the original.", {
        exact: true,
      })).toBeVisible();
      await expect(trigger).toHaveCount(0);
      await expect(reply).toBeVisible();
      await shot(`native-fork-notification-${theme.id}-1280`);
      await close.click();
    }
  });
}
