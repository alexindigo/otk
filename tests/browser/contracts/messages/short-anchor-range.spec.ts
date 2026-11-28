// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import type { ContentClock, Message, ServerFrame } from "@otk/protocol";
import { reply } from "../../pages/composer.ts";
import { prompt } from "../../pages/transcript.ts";

test("messages.short-anchor-range-preserves-the-painted-prompt", {
  tag: ["@messages", "@contracts"],
}, async ({ state, page }) => {
  const frames = await wire(page);
  await page.setViewportSize({ width: 1280, height: 1050 });
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Short transcript anchor range",
  });
  await openSession(state, page, session.id);
  await state.product("layout.patch", {
    rightCollapsed: false,
    rightView: "sessions",
  });
  await state.queue(["Short reply probe."]);
  await prompt(page, "Short anchor probe.");
  await reply(state, page, session.id, "Short reply probe.");
  await page.locator("[data-panel-view=timeline]").click();
  await page.locator(".otk-timeline-reveal").filter({
    hasText: "Short anchor probe.",
  }).click();

  const pane = page.getByRole("region", { name: "Transcript", exact: true });
  const bubble = pane.locator(".otk-user-bubble");
  await expect(bubble).toBeFocused();
  const measure = () =>
    pane.evaluate((el) => {
      const paneTop = el.getBoundingClientRect().top + el.clientTop;
      const flow = el.querySelector(".otk-message-flow")!
        .getBoundingClientRect();
      const row = el.querySelector(".otk-user-bubble")!.getBoundingClientRect();
      return {
        top: el.scrollTop,
        max: el.scrollHeight - el.clientHeight,
        y: row.top,
        origin: flow.top - paneTop + el.scrollTop,
        blank: Math.max(0, paneTop + el.clientHeight - flow.bottom),
        naturalMax: Math.max(
          0,
          Math.round(flow.bottom - paneTop + el.scrollTop - el.clientHeight),
        ),
      };
    });
  const before = await measure();
  expect(before.max).toBe(0);
  expect(before.blank, "The 108px prefix must still fit naturally")
    .toBeGreaterThan(108);

  // Publish one earlier context row at the real content-frame seam. Only its
  // measured size is fixture-controlled; normal origin admission, key order,
  // rendering and compensation run in production owners.
  const published = await pane.locator("[data-role=user]").evaluate((row) =>
    (globalThis as typeof globalThis & {
      transcriptPublication: Map<string, Message>;
    }).transcriptPublication.get(row.getAttribute("data-message")!)
  );
  expect(published).toBeDefined();
  const id = "short-anchor-late-context";
  await page.addStyleTag({
    content:
      `.otk-message-flow > .otk-virtual-list > .otk-virtual-item:has([data-message="${id}"]) { block-size: 108px; }`,
  });
  const paint = await pane.evaluateHandle((el, id) => {
    const bubble = el.querySelector(".otk-user-bubble")!;
    const relativeY = () =>
      bubble.getBoundingClientRect().top - el.getBoundingClientRect().top;
    const y = relativeY();
    const samples: { same: boolean; drift: number; max: number }[] = [];
    let active = true;
    const observe = () =>
      requestAnimationFrame(() => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          channel.port1.close();
          channel.port2.close();
          if (!active) return;
          if (el.querySelector(`[data-message="${id}"]`)) {
            samples.push({
              same: el.querySelector(".otk-user-bubble") === bubble,
              drift: Math.abs(relativeY() - y),
              max: el.scrollHeight - el.clientHeight,
            });
          }
          observe();
        };
        channel.port2.postMessage(null);
      });
    observe();
    return { samples, stop: () => active = false };
  }, id);
  // Sample the wire after the final await. A native frame can land while the
  // stylesheet is being installed; injecting its sequence again drops our row.
  const last = [...frames.received].reverse().find((frame) =>
    frame.t === "content" && frame.sessionID === session.id && !!frame.clock
  )?.clock as ContentClock | undefined;
  expect(last).toBeDefined();
  const late = {
    t: "content",
    sessionID: session.id,
    clock: { epoch: last!.epoch, seq: last!.seq + 1 },
    event: {
      op: "message.upsert",
      message: {
        id,
        sessionID: session.id,
        role: "context",
        time: { created: published!.time.created - 1 },
        sourceOrder: published!.sourceOrder === undefined
          ? undefined
          : published!.sourceOrder - 1,
        parts: [{
          kind: "text",
          id: `${id}-text`,
          blocks: [{
            b: "paragraph",
            inline: [{ i: "text", text: "Late context" }],
          }],
          synthetic: false,
        }],
      },
    },
  } satisfies Extract<ServerFrame, { t: "content" }>;
  frames.fault({ ...late });
  await expect(pane.locator(`[data-message="${id}"]`)).toHaveCount(1);
  const expectGeometry = async (max: number, naturalMax: number) => {
    await expect.poll(async () => {
      const sample = await measure();
      return {
        top: sample.top,
        max: sample.max,
        naturalMax: sample.naturalMax,
        shift: Math.round(sample.y - before.y),
        leading: Math.round(sample.origin - before.origin),
      };
    }).toEqual({ top: 108, max, naturalMax, shift: 0, leading: 0 });
  };
  await expectGeometry(108, 0);
  expect((await measure()).blank).toBeCloseTo(before.blank, 0);

  const grow = (size: number) =>
    pane.locator(".otk-message-flow").evaluate((flow, size) => {
      const row = document.createElement("div");
      row.style.blockSize = `${size}px`;
      flow.append(row);
    }, size);
  // Natural max moves 0 -> 54 -> 108 -> 132; total max must stay 108
  // until the owner retires its space, then follow the natural range alone.
  await grow(Math.round(before.blank) - 54);
  await expectGeometry(108, 54);
  expect((await measure()).blank).toBeCloseTo(54, 0);
  await grow(54);
  await expectGeometry(108, 108);
  expect((await measure()).blank).toBeCloseTo(0, 0);
  const framesPainted = await paint.evaluate(({ samples, stop }) => {
    stop();
    return samples;
  });
  await paint.dispose();
  expect(framesPainted.length).toBeGreaterThan(0);
  for (const [index, sample] of framesPainted.entries()) {
    expect(sample.same, `paint ${index} keeps the actual prompt node`).toBe(
      true,
    );
    expect(sample.drift, `paint ${index} prompt Y`).toBeLessThanOrEqual(1);
    expect(sample.max, `paint ${index} range`).toBeLessThanOrEqual(108);
  }
  await grow(24);
  await expectGeometry(132, 132);
  expect((await measure()).blank).toBe(0);
});
