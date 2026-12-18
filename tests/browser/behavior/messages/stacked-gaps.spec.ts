// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";

test.use({ profile: "messages-tools" });

type NativePart = {
  type: string;
  state?: { status?: string; input?: { description?: string } };
};

// 2.306: gaps whose older ends sit inside one long reply share one boundary.
test("messages.stacked-gaps-one-marker", {
  tag: ["@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  test.setTimeout(300_000);
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Stacked transcript gaps",
  });
  const step = (description: string, gate?: "held") =>
    state.controller.call<{ gate: string }>("queueScript", {
      lease: state.lease.lease,
      chunks: [],
      tool: { name: "bash", input: { command: "true", description } },
      ...(gate ? { gate } : {}),
    });
  // More new messages per cycle than one head and one bridge batch read.
  const cycles = 4, steps = 25;
  for (let i = 0; i < 3; i++) await step(`start-${i}`);
  const gates: string[] = [];
  for (let c = 1; c <= cycles; c++) {
    gates.push((await step(`c${c}-0`, "held")).gate);
    for (let i = 1; i < steps; i++) await step(`c${c}-${i}`);
  }
  await state.queue(["The long reply is done."]);
  const done = async (description: string) =>
    (await state.native<{ parts: NativePart[] }[]>(
      `/session/${session.id}/message`,
    )).some(({ parts }) =>
      parts.some((part) =>
        part.type === "tool" && part.state?.status === "completed" &&
        part.state.input?.description === description
      )
    );

  const socket = await wire(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSession(state, page, session.id);
  await state.native(`/session/${session.id}/prompt_async`, "POST", {
    agent: "build",
    model: { providerID: "fake", modelID: "scripted" },
    parts: [{ type: "text", text: "Run the long task" }],
  });
  await expect.poll(() => done("start-2"), { timeout: 60_000 }).toBe(true);

  const olderFrame = (frame: Frame, request?: Frame) => {
    const key = frame.ref?.key ??
      (frame.request as { key?: string } | undefined)?.key;
    const call = request ??
      socket.sent.find(({ frame }) =>
        key !== undefined && frame.ref?.key === key
      )?.frame;
    return call?.method === "session.messages" && !!call.params?.before;
  };
  // Each cycle misses a stretch of the reply while disconnected. Holding
  // earlier pages keeps every reconnect's gap open.
  for (let c = 1; c <= cycles; c++) {
    let welcome = false;
    socket.held.splice(0);
    socket.hold((frame) => welcome ||= frame.t === "welcome");
    socket.close();
    await expect.poll(() => welcome).toBe(true);
    await state.release(gates[c - 1]);
    await expect.poll(() => done(`c${c}-${steps - 1}`), {
      timeout: 60_000,
    }).toBe(true);
    socket.release();
    socket.hold(olderFrame);
    await expect.poll(() => socket.held.length, { timeout: 30_000 })
      .toBeGreaterThan(0);
  }

  const gap = page.locator(".otk-messages .otk-transcript-gap");
  socket.release();
  await expect(page.locator('.otk-transcript-gap[aria-busy="true"]'))
    .toHaveCount(0, { timeout: 30_000 });
  await expect(gap).toHaveCount(1);
  await expect(gap.getByText("Earlier messages not loaded", { exact: true }))
    .toBeVisible();
  await gap.getByRole("button", { name: "Load", exact: true }).click();
  await expect(gap).toHaveCount(0, { timeout: 60_000 });
});
