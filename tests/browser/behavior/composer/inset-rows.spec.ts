// SPDX-License-Identifier: LGPL-3.0-only
import { setTextSize } from "../../pages/text-size.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { sessionContext } from "../../pages/sessions.ts";
import { prompt, questions, reply, seed, tool } from "../../pages/attention.ts";
import {
  expectNoticeGeometry,
  noticeGeometry,
} from "../../pages/notice-geometry.ts";

test.describe("composer notice inset", () => {
  test.use({ profile: "revert-native" });
  test("composer.2.264 toast Details adds facts beyond title and reason", {
    tag: ["@composer", "@attention", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const frames = await wire(page);
    const session = await seed(state, "Details source");
    await openSession(state, page, session.id);
    await state.queue(["Reply to fork"]);
    await prompt(page, "Fork this conversation");
    await reply(page, session.id, "Reply to fork");
    await sessionContext(
      page,
      `[data-session="${session.id}"]`,
      "session.fork",
    );
    const stack = page.getByRole("region", { name: "Notifications" });
    const notice = stack.locator('.otk-toast[data-kind="info"]').filter({
      hasText: 'Forked from "Details source"',
    });
    await expect(notice.getByText("Files are shared with the original.", {
      exact: true,
    })).toBeVisible();
    const dismiss = { name: "Dismiss notification", exact: true };
    const details = { name: "Details", exact: true };
    // Check the painted notice, not a later state after its timed expiry.
    expect.soft(await notice.getByRole("button", details).count()).toBe(0);
    await page.screenshot({
      path: info.outputPath("reason-only-toast.png"),
      animations: "disabled",
    });
    await notice.getByRole("button", dismiss).click();

    const reason = "Could not read the observation journal";
    frames.fault({
      t: "error",
      code: "fixture-details",
      message: reason,
    });
    const failure = stack.locator('.otk-toast[data-kind="error"]').filter({
      hasText: reason,
    });
    await expect(failure.getByText(reason, { exact: true })).toBeVisible();
    const diagnostic = { exact: true };
    await expect(failure.getByText("Diagnostic ID", diagnostic)).toHaveCount(0);
    await failure.getByRole("button", details).click();
    const panel = failure.locator(".otk-toast-details");
    await expect(panel.getByText("Diagnostic ID", diagnostic)).toBeVisible();
    await expect(panel.locator("code")).toHaveText(
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
    );
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await page.screenshot({
        path: info.outputPath(`details-extra-${theme}.png`),
        animations: "disabled",
      });
    }
  });

  test("composer.joined-notice-borrows-input-content-edges", {
    tag: ["@composer", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const session = await seed(state, "Fork inset");
    await openSession(state, page, session.id);
    await state.queue(["Fork inset reply"]);
    await prompt(page, "A prompt to fork");
    await reply(page, session.id, "Fork inset reply");
    await sessionContext(
      page,
      `[data-session="${session.id}"]`,
      "session.fork",
    );
    const toast = page.locator(".otk-toast").filter({ hasText: /Forked from/ });
    await expect(toast).toBeVisible();
    await toast.locator(".otk-toast-close").focus();
    for (const width of [1440, 760]) {
      await page.setViewportSize({ width, height: 900 });
      await state.product("layout.patch", {
        leftCollapsed: width === 760,
        rightCollapsed: width === 760,
      });
      await expect(page.locator(".otk-project-inbox")).toHaveAttribute(
        "data-collapsed",
        String(width === 760),
      );
      for (const scale of ["100", "125"]) {
        await setTextSize(state, page, scale);
        await expect(page.locator("html")).toHaveCSS(
          "--otk-scale",
          String(Number(scale) / 100),
        );
        await expect(page.locator(".otk-composer-notice-row")).toHaveCount(0);
        await expect(toast).toBeVisible();
      }
    }
    await page.screenshot({
      path: info.outputPath("composer-inset-notice.png"),
      fullPage: true,
      animations: "disabled",
    });
    const before = await noticeGeometry(page, [
      ".otk-project-tabs",
      ".otk-messages",
      ".otk-composer",
      ".otk-send-button",
    ]);
    const field = page.locator(".otk-prompt-field"),
      footer = page.locator(".otk-prompt-actions");
    const mountedField = await field.elementHandle(),
      mountedFooter = await footer.elementHandle();
    await toast.locator(".otk-toast-close").click();
    await expect(toast).toHaveCount(0);
    await expectNoticeGeometry(page, before);
    expect(
      await field.evaluate((node, mounted) => node === mounted, mountedField),
    ).toBe(true);
    expect(
      await footer.evaluate((node, mounted) => node === mounted, mountedFooter),
    ).toBe(true);
  });
});

test.describe("composer takeover inset", () => {
  test.use({ profile: "contract-attention-native" });
  test("composer.dock-title-body-and-actions-borrow-one-content-inset", {
    tag: ["@composer", "@attention", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const session = await seed(state, "Composer inset");
    await openSession(state, page, session.id);
    const field = page.locator(".otk-prompt-field"),
      footer = page.locator(".otk-prompt-actions");
    const mountedField = await field.elementHandle(),
      mountedFooter = await footer.elementHandle();
    await tool(state, "read", { filePath: `${state.directory}/README.md` });
    await prompt(page, "Read the fixture");
    await expect(page.locator(".otk-permission-dock")).toBeVisible();
    const check = async () => {
      const edges = await page.locator(".otk-composer-dock").evaluate(
        (dock) => {
          const box = (selector: string) =>
            dock.querySelector(selector)!.getBoundingClientRect();
          const target = box(".otk-composer-target");
          const row = dock.querySelector(".otk-composer-activity")!,
            rowStyle = getComputedStyle(row);
          const right = row.getBoundingClientRect().right -
            parseFloat(rowStyle.paddingRight) -
            parseFloat(rowStyle.borderRightWidth);
          const surface = dock.querySelector(
            ".otk-composer-slot .otk-takeover > .otk-surface",
          )!;
          return [
            ".otk-surface-title",
            ".otk-surface-body",
            ".otk-surface-actions",
          ].map((selector) => {
            const node = surface.querySelector(selector)!,
              r = node.getBoundingClientRect(),
              css = getComputedStyle(node);
            return {
              selector,
              left: Math.abs(
                r.left + parseFloat(css.paddingLeft) - target.left,
              ),
              right: Math.abs(r.right - parseFloat(css.paddingRight) - right),
            };
          });
        },
      );
      for (const edge of edges) {
        expect(edge.left, edge.selector).toBeLessThanOrEqual(1);
        expect(edge.right, edge.selector).toBeLessThanOrEqual(1);
      }
    };
    for (const width of [1440, 760]) {
      await page.setViewportSize({ width, height: 900 });
      await state.product("layout.patch", {
        leftCollapsed: width === 760,
        rightCollapsed: width === 760,
      });
      await expect(page.locator(".otk-project-inbox")).toHaveAttribute(
        "data-collapsed",
        String(width === 760),
      );
      for (const scale of ["100", "125"]) {
        await setTextSize(state, page, scale);
        await expect(page.locator("html")).toHaveCSS(
          "--otk-scale",
          String(Number(scale) / 100),
        );
        await check();
      }
    }
    await page.screenshot({
      path: info.outputPath("composer-inset-permission.png"),
      fullPage: true,
      animations: "disabled",
    });
    await page.getByRole("button", { name: "Reject", exact: true }).click();
    await page.getByRole("button", { name: "Reject request", exact: true })
      .click();
    await expect(page.locator(".otk-permission-dock")).toHaveCount(0);
    await tool(state, "question", { questions: [questions[0]] });
    await prompt(page, "Ask the fixture question");
    await expect(page.locator(".otk-question-dock")).toBeVisible();
    expect(
      await field.evaluate((node, mounted) => node === mounted, mountedField),
    ).toBe(true);
    expect(
      await footer.evaluate((node, mounted) => node === mounted, mountedFooter),
    ).toBe(true);
    await check();
    await page.screenshot({
      path: info.outputPath("composer-inset-question.png"),
      fullPage: true,
      animations: "disabled",
    });
  });
});
