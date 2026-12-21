// SPDX-License-Identifier: LGPL-3.0-only
import { deliveryNoticeAction } from "../../pages/delivery-notice.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { expectBrowserOperationDiagnostic } from "../../pages/otk-notice.ts";
import { cssLength } from "../../pages/css-length.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { sessionContext } from "../../pages/sessions.ts";
import { scrollTranscript } from "../../pages/transcript.ts";
import { newSessionInTask, seedSessionTask } from "../../pages/crumbs.ts";
import type { RpcMethod } from "@otk/protocol";

function finishWhileAway(frames: Awaited<ReturnType<typeof wire>>) {
  const generation = [...frames.received].reverse().find((frame) =>
    frame.t === "inbox.snapshot"
  )?.generation;
  expect(typeof generation).toBe("string");
  const id = Date.now();
  frames.fault({
    t: "inbox.settlement",
    generation,
    revision: id,
    values: [{
      sessionID: "tstv1-core",
      value: { id, outcome: "succeeded", live: true, unseen: true },
    }],
  });
}

test.describe("independent control", () => {
  test.use({ profile: "contract-messages-public-ui" });
  test("transport.rejected-select-control-has-no-inline-alert", {
    tag: ["@transport", "@isolated", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    await page.goto(`${state.url}/?layout-tabs&reject-tab-control`);
    const strip = page.getByRole("region", { name: "Project tabs" });
    await strip.getByRole("tab", { name: /Independent task/ }).click();
    await expect.soft(strip.getByRole("alert")).toHaveCount(0);
    const stack = page.getByRole("region", {
      name: "Notifications",
      exact: true,
    });
    const { close } = await expectBrowserOperationDiagnostic(
      page,
      "Changing session tabs failed",
      "Tab control fixture refused",
    );
    await expect(stack.locator(".otk-toast")).toHaveCount(1);
    await close.click();
    await expect(stack.locator(".otk-toast")).toHaveCount(0);
  });
});

test.describe("real operation owner", () => {
  test.use({ profile: "contract-messages-failure-ownership" });
  test("transport.tab-operation-refusal-is-one-dismissible-toast", {
    tag: ["@transport", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await seedSessionTask(state, "tstv1-core", "Creation refusal task");
    const create = "tasks.createSession" satisfies RpcMethod;
    const frames = await wire(page, (frame) => {
      // S18: refuse the strip's captured create-in-task intent at its owner.
      if (frame.t === "request" && frame.method === create) {
        return { ...frame, params: { taskID: 1 } } as typeof frame;
      }
      return frame;
    });
    await openSession(state, page, "tstv1-core");
    await newSessionInTask(page).click();
    await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
    await promptBox(page).fill("Trigger create refusal toast");
    await promptBox(page).press("Enter");
    await expect.poll(() => {
      const request = frames.sent.find(({ frame }) =>
        frame.t === "request" && frame.method === create
      )?.frame;
      if (!request?.ref) return false;
      return frames.received.some((frame) =>
        (frame.t === "request.result" || frame.t === "request.rejected") &&
        frame.ref?.key === request.ref?.key
      );
    }).toBe(true);
    expect(
      frames.sent.filter(({ frame }) =>
        frame.t === "request" && frame.method === create
      ),
    ).toHaveLength(1);
    const cards = page.locator(".otk-toast");
    await expect(cards).toHaveCount(1);
    await expect(page.locator(".otk-project-tabs [role=alert]")).toHaveCount(0);
    const close = cards.getByRole("button", { name: "Dismiss notification" });
    await close.focus();
    await close.press("Enter");
    await expect(cards).toHaveCount(0);
  });

  test("transport.send-refusal-does-not-consume-draft-or-native-history", {
    tag: ["@transport", "@isolated", "@composer"],
  }, async ({ isolatedState: state, page }) => {
    await openSession(state, page, "tstv1-core");
    const nativeRecord = page.locator('[data-message="assistant"]');
    await expect(nativeRecord).toContainText("Retained native failure");
    const cards = page.locator(".otk-toast");
    await expect(cards).toHaveCount(0);
    const input = promptBox(page);
    const draft = "Keep this draft across toast dismissal";
    await input.fill(draft);
    await input.press("Enter");
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText("Retained native failure");
    await expect(page.locator(".otk-composer-dock")).not.toContainText(
      "Retained native failure",
    );
    await cards.getByRole("button", { name: "Dismiss notification" }).click();
    await expect(cards).toHaveCount(0);
    // D116: dismissing the D87 reference does not edit or discard the prompt.
    const rejected = page.locator(
      '[data-role="user"][data-send-state="failed"]',
    ).filter({ hasText: draft });
    await expect(rejected).toHaveCount(1);
    await expect(rejected).toContainText("Not sent: Retained native failure");
    await expectPrompt(input, "");
    await (await deliveryNoticeAction(rejected, "Edit")).click();
    await expect(rejected).toHaveCount(0);
    await expectPrompt(input, draft);
    await expect(nativeRecord).toContainText("Retained native failure");
  });

  test("transport.toast-frame-anchor-survives-shell-and-notification-changes", {
    tag: ["@transport", "@attention", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    await page.addInitScript(() => {
      document.hasFocus = () => false;
    });
    const frames = await wire(page);
    await page.setViewportSize({ width: 1600, height: 900 });
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "hold",
    });
    await openSession(state, page, "tstv1-core");
    const frame = page.locator(".otk-app");
    const stack = page.getByRole("region", { name: "Notifications" });
    const cards = stack.locator(".otk-toast");
    const reading = () =>
      stack.evaluate((layer) => {
        const transcript = layer.closest(".otk-transcript-stage");
        const anchor = (transcript ?? layer.closest(".otk-app")!)
          .getBoundingClientRect();
        const rect = (el: Element) => {
          const { left, top, right, bottom } = el.getBoundingClientRect();
          return [
            left - anchor.right,
            top - anchor.bottom,
            right - anchor.right,
            bottom - anchor.bottom,
          ];
        };
        return {
          transcript: !!transcript,
          edge: rect(layer).slice(2),
          cards: Object.fromEntries(
            Array.from(layer.querySelectorAll(".otk-toast"), (card) => [
              card.getAttribute("data-note")!,
              rect(card),
            ]),
          ),
        };
      });
    const fault = (message: string) =>
      frames.fault({
        t: "error",
        code: "fixture",
        message,
      });
    fault("Could not read the project index");
    const first = cards.filter({ hasText: "Could not read the project index" });
    await expect(first).toHaveCount(1);
    const anchor = await reading();
    const gutter = await cssLength(frame, "--overlay-gutter");
    const samples = { initial: anchor } as Record<string, typeof anchor>;
    const unchanged = async (
      label: string,
      before = anchor,
      except?: string,
    ) => {
      const after = samples[label] = await reading();
      const near = (a: number[], b: number[], part: string) => {
        for (const [i, value] of a.entries()) {
          expect.soft(Math.abs(value - b[i]), `${label}: ${part}[${i}]`)
            .toBeLessThanOrEqual(0.5);
        }
      };
      // 2.242: use the transcript while the conversation is visible. With no
      // conversation, the same cards still use the frame fallback.
      expect(after.transcript).toBe(label !== "session closed");
      near(
        after.transcript ? [0, 0] : [-gutter, -gutter],
        after.edge,
        "host edge in its current region",
      );
      for (const [id, rect] of Object.entries(before.cards)) {
        if (id === except) continue;
        expect(after.cards[id], `${label}: unchanged card is still mounted`)
          .toBeDefined();
        near(rect, after.cards[id], id);
      }
    };

    for (const axis of ["left", "right"]) {
      for (const collapsed of [true, false]) {
        await state.product("layout.patch", {
          [`${axis}Collapsed`]: collapsed,
        });
        await expect(frame).toHaveAttribute(
          `data-${axis}-collapsed`,
          String(collapsed),
        );
        await unchanged(`${axis} collapsed=${collapsed}`);
      }
    }
    const editor = promptBox(page);
    const dock = page.locator(".otk-composer-dock");
    const originalHeight = (await dock.boundingBox())!.height;
    await editor.fill("One line\nTwo lines\nThree lines\nFour lines");
    await expect.poll(async () => (await dock.boundingBox())!.height)
      .toBeGreaterThan(originalHeight);
    await unchanged("composer grew");
    await editor.fill("");

    const pages = (await state.observe<{ pages: unknown[] }>()).pages.length;
    await scrollTranscript(page, false);
    await expect.poll(async () =>
      (await state.observe<{ pages: unknown[] }>()).pages.length
    ).toBeGreaterThan(pages);
    await expect(page.getByRole("region", { name: "Transcript", exact: true }))
      .toHaveAttribute("aria-busy", "false");
    await unchanged("transcript scrolled and loaded older messages");

    await sessionContext(page, '[data-session="tstv1-core"]', "session.close");
    await expect(editor).toHaveCount(0);
    await unchanged("session closed");
    await openSession(state, page, "tstv1-core");
    await unchanged("session opened");

    fault("A second, wider project operation failed");
    const second = cards.filter({
      hasText: "A second, wider project operation failed",
    });
    await expect(second).toHaveCount(1);
    await unchanged("wider toast arrived");
    const pair = await reading();
    const details = second.getByRole("button", {
      name: "Details",
      exact: true,
    });
    await details.click();
    const panel = second.locator(".otk-popover-panel:popover-open");
    await expect(panel.getByText("Diagnostic ID", { exact: true }))
      .toBeVisible();
    await expect(panel).toContainText(
      "A second, wider project operation failed",
    );
    const placement = await second.evaluate((card) => {
      const panel = card.querySelector(".otk-popover-panel:popover-open")!;
      const content = panel.querySelector(".otk-toast-details")!;
      const rect = panel.getBoundingClientRect();
      return {
        beside: rect.right <= card.getBoundingClientRect().left,
        inFrame: rect.left >= 0 && rect.top >= 0 && rect.bottom <= innerHeight,
        selectable: getComputedStyle(content).userSelect === "text",
      };
    });
    expect(placement).toEqual({
      beside: true,
      inFrame: true,
      selectable: true,
    });
    await unchanged("Details opened without changing either card", pair);
    await editor.click();
    await expect(panel).toHaveCount(0);
    await expect(details).toBeFocused();
    await unchanged("outside click closed Details", pair);
    await details.click();
    await expect(panel).toBeVisible();
    await second.getByRole("button", {
      name: "Dismiss notification",
      exact: true,
    }).click();
    await expect(panel).toHaveCount(0);
    await expect(second).toHaveCount(0);
    await unchanged("another toast dismissed");

    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
    frames.fault({
      t: "storage",
      state: {
        degraded: true,
        gap: 1,
        failure: {
          code: "storage.fixture",
          retry: "none",
          diagnosticID: "fixture",
          facts: { reason: "Storage could not save the current observation" },
        },
      },
    });
    const storage = stack.locator('[data-note="storage/local"]');
    await expect(storage).toContainText(
      "Storage could not save the current observation",
    );
    await unchanged("storage failure arrived");
    fault("Could not save the sidebar preference");
    const third = cards.filter({
      hasText: "Could not save the sidebar preference",
    });
    await expect(third).toHaveCount(1);
    const mixed = await reading();
    const storageDetails = storage.getByRole("button", {
      name: "Details",
      exact: true,
    });
    await storageDetails.click();
    await expect(storage.getByText("Diagnostic ID", { exact: true }))
      .toBeVisible();
    await unchanged("middle card opened Details", mixed);
    await page.keyboard.press("Escape");
    await expect(storageDetails).toHaveAttribute("aria-expanded", "false");
    await expect(storageDetails).toBeFocused();
    await unchanged("middle card closed Details", mixed);
    frames.fault({ t: "storage", state: { degraded: false, gap: 2 } });
    await expect(storage).toHaveCount(0);
    await expect(stack.locator(".otk-toast-gap")).toHaveCount(1);
    await unchanged(
      "silent recovery preserves top and bottom rects",
      mixed,
      "storage/local",
    );
    await third.getByRole("button", {
      name: "Dismiss notification",
      exact: true,
    }).click();
    await expect(third).toHaveCount(0);
    await expect(stack.locator(".otk-toast-gap")).toHaveCount(0);
    await unchanged(
      "outer dismissal trims the gap without moving the bottom card",
    );
    frames.fault({ t: "storage", state: { degraded: false, gap: 3 } });
    await expect(storage).toHaveCount(0);
    finishWhileAway(frames);
    const timed = cards.filter({ hasText: "Session done" });
    await expect(timed).toBeVisible();
    await page.mouse.move(1, 1);
    await editor.focus();
    await page.clock.runFor(5999);
    await expect(timed).toBeVisible();
    await unchanged("attention timer running");
    await page.clock.runFor(101);
    await expect(timed).toHaveCount(0);
    await unchanged("attention timer expired");
    await info.attach("frame-toast-rects", {
      body: JSON.stringify(samples),
      contentType: "application/json",
    });
  });

  test("transport.operation-toast-theme-captures", {
    tag: ["@transport", "@isolated", "@visual"],
  }, async ({ isolatedState: state, page }, info) => {
    await page.addInitScript(() => {
      document.hasFocus = () => false;
    });
    const frames = await wire(page);
    await page.setViewportSize({ width: 1280, height: 860 });
    await openSession(state, page, "tstv1-core");
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
    const capture = async (name: string) => {
      if (process.env.OTK_D87_FINAL_CAPTURES !== "1") return;
      await page.screenshot({
        path: info.outputPath(`${name}.png`),
        fullPage: true,
      });
    };
    for (
      const [index, theme] of ["otk-dark", "otk-light", "otk-light-stone"]
        .entries()
    ) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      frames.fault({
        t: "error",
        code: "fixture",
        message: "Could not read the project index",
      });
      const cards = page.locator(".otk-toast");
      const error = cards.filter({
        hasText: "Could not read the project index",
      });
      await expect(error).toHaveCount(1);
      await capture(`${theme}-sticky`);
      const details = error.getByRole("button", {
        name: "Details",
        exact: true,
      });
      await details.click();
      await expect(error.getByText("Diagnostic ID", { exact: true }))
        .toBeVisible();
      await capture(`${theme}-sticky-details`);
      await details.click();
      if (index === 0) {
        const frame = page.locator(".otk-app");
        await expect(frame).toHaveAttribute("data-left-collapsed", "false");
        await capture("sidebar-open");
        await state.product("layout.patch", { leftCollapsed: true });
        await expect(frame).toHaveAttribute("data-left-collapsed", "true");
        await capture("sidebar-closed");
        await state.product("layout.patch", { leftCollapsed: false });
        await expect(frame).toHaveAttribute("data-left-collapsed", "false");
      }
      frames.fault({
        t: "storage",
        state: { degraded: false, gap: index + 1 },
      });
      await expect(cards.and(page.locator('[data-note="storage/local"]')))
        .toHaveCount(0);
      finishWhileAway(frames);
      const done = cards.filter({ hasText: "Session done" });
      await expect(done).toBeVisible();
      await capture(`${theme}-timed-attention`);
      const box = (await done.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.clock.runFor(6100);
      await expect(done).toBeVisible();
      await page.setViewportSize({ width: 680, height: 820 });
      await expect(cards).toHaveCount(2);
      await expect(error).toBeVisible();
      await expect(done).toBeVisible();
      await error.getByRole("button", { name: "Dismiss notification" }).click({
        trial: true,
      });
      await capture(`${theme}-narrow`);
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.mouse.move(1, 1);
      await promptBox(page).focus();
      await expect(done.locator(":scope:hover, :scope:focus-within"))
        .toHaveCount(0);
      await page.clock.runFor(6100);
      await expect(done).toHaveCount(0);
      await expect(error).toBeVisible();
      await error.getByRole("button", { name: "Dismiss notification" }).click();
      await expect(cards).toHaveCount(0);
      await capture(`${theme}-dismissed`);
    }
  });
});
