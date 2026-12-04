// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { settledNativeReply } from "../../pages/transcript.ts";
import { setTextSize } from "../../pages/text-size.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";

test.use({ profile: "revert-native" });

for (const width of [1280, 600]) {
  test(`transport.toast-clear-of-composer-${width}`, {
    tag: ["@transport", "@composer", "@attention", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    await page.setViewportSize({ width, height: 800 });
    const source = await state.native<{ id: string }>("/session", "POST", {
      title: "A conversation with notices",
    });
    const seedReply = "This conversation already has a transcript.";
    await state.queue([seedReply]);
    await state.product("session.prompt", {
      sessionID: source.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Open a conversation" }],
    });
    await settledNativeReply(state, source.id, seedReply);
    const frames = await wire(page);
    await openSession(state, page, source.id, {
      leftCollapsed: width === 600,
      rightCollapsed: true,
    });
    await expect(page.getByText(seedReply, { exact: true })).toBeVisible();
    const editor = promptBox(page);
    const draft = `Send while a notice is visible at ${width}px`;
    await editor.click();
    await expect(editor).toBeFocused();
    await editor.pressSequentially(draft);
    await expectPrompt(editor, draft);
    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeEnabled();
    const host = page.getByRole("region", {
      name: "Notifications",
      exact: true,
    });
    const stack = host.locator(".otk-toast-stack");
    const cards = stack.locator(".otk-toast");
    const transcript = page.locator(".otk-transcript-stage");
    const composer = page.locator(".otk-composer-dock");
    for (const count of [1, 3]) {
      for (let n = count === 1 ? 1 : 2; n <= count; n++) {
        frames.fault({
          t: "error",
          code: `fixture-${n}`,
          message: `Checking whether the previous prompt was submitted: ${n}`,
        });
      }
      await expect(cards).toHaveCount(count);
      await expect(composer).toBeVisible();
      for (const card of await cards.all()) await expect(card).toBeInViewport();
      const bounds = await Promise.all([
        host.boundingBox(),
        stack.boundingBox(),
        transcript.boundingBox(),
        composer.boundingBox(),
      ]);
      await info.attach(`placement-${width}-${count}`, {
        body: JSON.stringify(bounds),
        contentType: "application/json",
      });
      const [layer, toasts, pane, dock] = bounds.map((box) => {
        expect(box).not.toBeNull();
        return box!;
      });
      expect.soft(layer.y + layer.height, "host stays above the composer")
        .toBeLessThanOrEqual(dock.y);
      expect.soft(toasts.y + toasts.height, "stack stays above the composer")
        .toBeLessThanOrEqual(dock.y);
      expect.soft(toasts.y + toasts.height, "stack stays in the transcript")
        .toBeLessThanOrEqual(pane.y + pane.height);
    }
    const reply = "Send reached the provider without dismissing the notices.";
    await state.queue([reply]);
    await send.click({ timeout: 5_000 });
    await expect(page.getByText(reply, { exact: true })).toBeVisible();
    await expect(cards).toHaveCount(3);
  });
}

test("transport.toast-stack-scrolls-with-unclipped-cards-at-125-percent", {
  tag: ["@transport", "@composer", "@attention", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 600, height: 760 });
  const source = await state.native<{ id: string }>("/session", "POST", {
    title: "An empty conversation with notices",
  });
  const frames = await wire(page);
  await openSession(state, page, source.id, {
    leftCollapsed: true,
    rightCollapsed: true,
  });
  await setTextSize(state, page, "125");
  await expect.poll(() =>
    page.locator("html").evaluate((root) =>
      getComputedStyle(root).getPropertyValue("--otk-scale").trim()
    )
  ).toBe("1.25");

  const host = page.getByRole("region", { name: "Notifications", exact: true });
  const stack = host.locator(".otk-toast-stack");
  const cards = stack.locator(".otk-toast");
  const composer = page.locator(".otk-composer-dock");
  function publish(n: number) {
    frames.fault({
      t: "error",
      code: `fixture-${n}`,
      message: `Send status for draft ${n}`,
    });
  }
  async function expectCompleteCard(n: number) {
    const card = cards.filter({ hasText: `Send status for draft ${n}` });
    await expect(card).toHaveCount(1);
    await expect.poll(() =>
      card.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const port = el.parentElement!.getBoundingClientRect();
        const dock = document.querySelector(".otk-composer-dock")!
          .getBoundingClientRect();
        const outside = (r: DOMRect, parent: DOMRect) =>
          r.top < parent.top - 1 || r.bottom > parent.bottom + 1 ||
          r.left < parent.left - 1 || r.right > parent.right + 1;
        const clipped = Array.from(
          el.querySelectorAll(".otk-toast-row, button"),
        )
          .filter((content) => content.getClientRects().length)
          .filter((content) => outside(content.getBoundingClientRect(), box))
          .map((content) => content.className);
        return {
          clipped,
          inScrollport: !outside(box, port),
          aboveComposer: box.bottom <= dock.top,
        };
      }), { message: `Draft ${n} card and controls fit after scrolling to it` })
      .toEqual({ clipped: [], inScrollport: true, aboveComposer: true });
  }
  await expect(composer).toBeVisible();
  const originalDock = await composer.boundingBox();
  for (const n of [1, 2, 3]) {
    publish(n);
    await expect(cards).toHaveCount(n);
  }
  await expectCompleteCard(3);
  const scrollBar = host.getByRole("scrollbar", { name: "Vertical scroll" });
  await expect(scrollBar).not.toHaveAttribute("aria-valuemax", "0");
  await cards.first().hover();
  await page.mouse.wheel(0, 600);
  await expectCompleteCard(1);
  await expect(scrollBar).not.toHaveAttribute("aria-valuenow", "0");
  publish(4);
  await expectCompleteCard(4);
  expect(await composer.boundingBox()).toEqual(originalDock);
  await info.attach("scrollable-toast-stack-at-125-percent", {
    body: await page.screenshot({ animations: "disabled" }),
    contentType: "image/png",
  });
});
