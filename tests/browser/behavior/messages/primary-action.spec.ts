// SPDX-License-Identifier: LGPL-3.0-only
import type { ServerFrame } from "@otk/protocol";
import { expectPrompt, promptBox, promptValue } from "../../support/prompt.ts";
// Permanent contract copied from INV-S's missing-Send regression.
import { expect, test } from "../../fixtures/evidence.ts";
import { patchHarnessCapabilities } from "../../fixtures/harness-roster.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";
import { completeUpload, holdUploads, upload } from "../../pages/composer.ts";
import {
  primarySlot,
  send as composerPrimary,
  stop as composerStop,
} from "../../pages/primary-action.ts";

for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
  test(`composer.primary-action-visible-${theme}`, {
    tag: ["@composer", "@messages"],
  }, async ({ state, page }, info) => {
    const target = await state.native<{ id: string }>("/session", "POST", {
      title: "Primary action contract",
    });
    const frames = await wire(page);
    await state.product("prefs.set", { key: "theme", value: theme });
    await state.product("prefs.set", { key: "animationsOff", value: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await openSession(state, page, target.id);
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    const send = page.getByRole("button", { name: "Send", exact: true });
    const input = promptBox(page);
    const capture = async (state: string) => {
      const proof = process.env.OTK_COMPOSER_REFUSAL_SCREENSHOTS;
      if (proof && state.startsWith("refusal-")) {
        const primary = composerPrimary(page);
        await primary.focus();
        await expect(primary).toBeFocused();
        const box = (await primary.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        const frame = page.getByRole("tooltip");
        await expect(frame).toBeVisible();
        const spacing = await frame.evaluate((node) => {
          const surface = node.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(node);
          const label = range.getBoundingClientRect();
          const css = getComputedStyle(node);
          return {
            gaps: [
              label.left - surface.left,
              surface.right - label.right,
              label.top - surface.top,
              surface.bottom - label.bottom,
            ],
            padding: [
              css.paddingLeft,
              css.paddingRight,
              css.paddingTop,
              css.paddingBottom,
            ].map(parseFloat),
          };
        });
        for (const [i, gap] of spacing.gaps.entries()) {
          expect(gap).toBeGreaterThanOrEqual(spacing.padding[i] - 0.5);
        }
        expect(Math.abs(spacing.gaps[0] - spacing.gaps[1])).toBeLessThanOrEqual(
          1,
        );
        await page.screenshot({
          path: `${proof}/composer-${state}-${theme}.png`,
          fullPage: true,
        });
        await page.mouse.move(1, 1);
      }
      if (process.env.OTK_SND1_SCREENSHOTS) {
        await page.screenshot({
          path:
            `${process.env.OTK_SND1_SCREENSHOTS}/${process.env.OTK_SND1_STAMP}-snd1-${theme}-${state}.png`,
          fullPage: true,
        });
      }
    };
    const blocked = async (reason: string, screenshot?: string) => {
      await expect(send).toBeVisible();
      await expect(send).toBeDisabled();
      await expect(send).toHaveAccessibleDescription(
        new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );
      const before = frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue"
      ).length;
      const draft = await promptValue(input);
      await input.press("Enter");
      await send.evaluate((button) =>
        (button as HTMLButtonElement).click()
      );
      await expect(page.locator(".otk-prompt-announcement")).toHaveText(reason);
      if (screenshot) await capture(`refusal-${screenshot}`);
      await expectPrompt(input, draft);
      expect(
        frames.sent.filter(({ frame }) =>
          frame.method === "session.outbox.enqueue"
        ),
      ).toHaveLength(before);
    };
    await expectPrompt(input, "");
    await blocked("Write a message", "empty");
    await send.focus();
    await expect(send).toBeFocused();
    const original = await send.elementHandle();
    const emptyBox = await primarySlot(send);
    await capture("empty");
    await input.fill("   ");
    await blocked("Write a message");
    await input.fill("A sendable draft");
    await expect(send).toBeEnabled();
    expect(await primarySlot(send)).toEqual(emptyBox);
    await capture("typed");
    await input.fill("");
    await blocked("Write a message");
    expect(await send.evaluate((node, original) => node === original, original))
      .toBe(true);

    await holdUploads(page);
    await upload(page, [{
      name: "image.png",
      mime: "image/png",
      bytes:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=",
    }]);
    await blocked("Waiting for attachment", "reading-attachment");
    await completeUpload(page, 0);
    await expect(send).toBeEnabled(); // Image-only is sendable.
    await page.getByRole("button", { name: "Remove Image 1", exact: true })
      .click();
    await page.evaluate(() => {
      File.prototype.arrayBuffer = () =>
        Promise.reject(new Error("file read failed"));
    });
    await upload(page, [{
      name: "broken.png",
      mime: "image/png",
      bytes: "YQ==",
    }]);
    await blocked("Remove or retry the failed attachment", "failed-attachment");
    await page.getByRole("button", { name: "Remove Image 1", exact: true })
      .click();

    // Hold a real mutation receipt, not a fabricated pending product state.
    const running = await state.queue(["A running turn"], "held");
    frames.hold((frame, request) =>
      frame.t === "request.result" &&
      request?.method === "session.outbox.enqueue"
    );
    await input.fill("Start a running turn");
    await send.click();
    const stop = composerStop(page);
    await expect(stop).toBeEnabled();
    await expect(input).toBeFocused();
    // D106: Stop is the same node in the same slot, not a second button.
    const primary = composerPrimary(page);
    await expect(primary).toHaveCount(1);
    await expect(send).toHaveCount(0);
    expect(await primarySlot(primary)).toEqual(emptyBox);
    const stopBox = await primarySlot(stop);
    expect(stopBox.top + stopBox.height / 2).toBeCloseTo(
      emptyBox.top + emptyBox.height / 2,
      1,
    );
    expect(stopBox.left).toBe(emptyBox.left);
    expect(await stop.evaluate((node, original) => node === original, original))
      .toBe(true);
    const gaps = await stop.evaluate((node) => {
      const button = node.getBoundingClientRect();
      const icon = node.querySelector("rect")!.getBoundingClientRect();
      return [
        icon.left - button.left,
        button.right - icon.right,
        icon.top - button.top,
        button.bottom - icon.bottom,
      ];
    });
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
    await expect(page.getByLabel("Message destination")).toBeInViewport();
    await capture("stop");
    const prompts = () =>
      frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue"
      );
    // Preparation precedes the wire; extra RPCs are measured after the original.
    await expect.poll(() => prompts().length).toBe(1);
    await expectPrompt(input, ""); // D116: Sending already lives in its bubble.
    await input.press("Enter");
    // D112/D116: the outstanding send progress outranks the empty-edit refusal.
    await expect(page.locator(".otk-prompt-announcement")).toHaveText(
      "Sending",
    );
    await expect(input).toBeFocused();
    await expectPrompt(input, "");
    expect(frames.sent.filter(({ frame }) => frame.method === "session.abort"))
      .toHaveLength(0);
    await capture("refusal-enter-cannot-stop");
    expect(prompts()).toHaveLength(1);
    await input.fill("Second message retained while sending");
    await expect(send).toHaveAccessibleDescription(
      /Send - queued until the reply finishes/,
    );
    // A new draft swaps the one control back to Send (D106).
    await expect(stop).toHaveCount(0);
    await expect(send).toBeDisabled();
    await expectPrompt(input, "Second message retained while sending");
    // D117: enable the next queue action after custody transfers, even
    // though the first native turn is still working.
    frames.release();
    await expect(send).toBeEnabled();
    await capture("queue-available");
    await input.fill("");
    await expect(stop).toBeEnabled();
    // Enter while sending is consumed; the sent draft clears.
    await expectPrompt(input, "");
    await expect(page.locator(`[data-session="${target.id}"]`)).toHaveAttribute(
      "data-status",
      "busy",
    );
    await input.fill("Keep this draft during the running turn");
    await expect(send).toBeEnabled();
    await capture("running");
    expect(frames.sent.filter(({ frame }) => frame.method === "session.abort"))
      .toHaveLength(0);
    expect(prompts()).toHaveLength(1);
    const payload = frames.sent.find(({ frame }) =>
      frame.method === "session.outbox.enqueue"
    )!.frame.params!;
    expect(payload).toHaveProperty("delivery", "idle");
    // Admission and the visible Stop control can precede native provider
    // acquisition. Disconnect only after the provider owns the held reply.
    await expect.poll(async () => {
      const { requests } = await state.observe<{ requests: unknown[] }>({
        fields: ["requests"],
      });
      return requests.some((request) => {
        const body = JSON.stringify(request);
        return body.includes("Start a running turn") &&
          !body.includes("Generate a title for this conversation:");
      });
    }).toBe(true);

    // Prevent reconnection while closing the actual product socket.
    // A1 (2.320): normal prompt Send stays enabled offline via the browser
    // held-send queue.
    await page.context().setOffline(true);
    frames.close();
    await expect(send).toBeEnabled();
    await capture("offline");
    await page.context().setOffline(false);
    await expect(send).toBeEnabled();
    await expectPrompt(input, "Keep this draft during the running turn");
    await page.getByRole("button", { name: "Collapse projects", exact: true })
      .click();
    await page.getByRole("button", {
      name: "Collapse right panel",
      exact: true,
    }).click();
    await page.setViewportSize({ width: 600, height: 800 });
    await expect(send).toBeInViewport();
    expect((await send.boundingBox())!.width).toBe(emptyBox.width);
    await state.release(running.gate);
    await info.attach("send-control", {
      body: JSON.stringify({
        emptyBox,
        finalBox: await primarySlot(send),
        sameNode: await send.evaluate(
          (node, original) => node === original,
          original,
        ),
      }),
      contentType: "application/json",
    });
    expect(await send.evaluate((node, original) => node === original, original))
      .toBe(true);
  });
}

test(
  "composer.primary-action-unsupported-capability",
  { tag: "@composer" },
  async ({ state, page }) => {
    let prompts = 0;
    await page.routeWebSocket("**/ws", (socket) => {
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        const frame = parseWsTestFrame(message);
        if (frame.method === "session.outbox.enqueue") prompts++;
        server.send(message);
      });
      server.onMessage((message) => {
        const frame = parseWsTestFrame<ServerFrame>(message);
        if (frame.t !== "welcome" && frame.t !== "harness") {
          return socket.send(message);
        }
        socket.send(JSON.stringify(
          patchHarnessCapabilities(frame, ({ capabilities }) => ({
            capabilities: capabilities.filter((name) => name !== "prompt"),
          })),
        ));
      });
    });
    const target = await state.native<{ id: string }>("/session", "POST", {
      title: "Unavailable prompt capability",
    });
    await openSession(state, page, target.id);
    await promptBox(page).fill("Keep this draft");
    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeVisible();
    await expect(send).toBeDisabled();
    await expect(send).toHaveAccessibleDescription(
      /Sending is not supported here$/,
    );
    await promptBox(page).press("Enter");
    await send.evaluate((node) => (node as HTMLButtonElement).click());
    expect(prompts).toBe(0);
  },
);
