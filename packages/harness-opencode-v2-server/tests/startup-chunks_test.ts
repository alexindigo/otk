// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { applyStartupChunks, startupHistory } from "../startup-chunks.ts";
import { runServingTurn } from "@otk/harness";

Deno.test("startup resumption gives socket I/O a turn before the next packet", async () => {
  const order: string[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => {
      order.push("request");
      return Response.json({ ok: true });
    },
  );
  try {
    const answer = fetch(`http://127.0.0.1:${server.addr.port}`).then(
      async (response) => {
        assertEquals(await response.json(), { ok: true });
        order.push("answer");
      },
    );
    await runServingTurn(() => order.push("next packet"));
    await answer;
    assertEquals(order, ["request", "answer", "next packet"]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("startup history slices oversized native pages at the serving budget", async () => {
  const steps: (string | readonly number[])[] = [];
  await applyStartupChunks(
    startupHistory([[0, 1, 2, 3, 4], [], [5]]),
    { maxRows: 2, budgetMs: 4, cpu: 0.25 },
    new AbortController().signal,
    (rows) => {
      steps.push(rows);
    },
    () =>
      Promise.resolve().then(() => {
        steps.push("interactive");
      }),
  );
  assertEquals(steps, [
    [0],
    "interactive",
    [1, 2],
    "interactive",
    [3, 4],
    "interactive",
    [5],
    "interactive",
  ]);
});

Deno.test("startup budgets staging, commit, publication and its queued flush together", async () => {
  const batches: (readonly number[])[] = [];
  const idle: number[] = [];
  let time = 0;
  await applyStartupChunks(
    [0, 1, 2, 3, 4, 5, 6],
    { maxRows: 64, budgetMs: 4, cpu: 0.25 },
    new AbortController().signal,
    (rows) => {
      batches.push(rows);
      time += rows.length;
      if (rows.includes(1)) queueMicrotask(() => time += 6);
    },
    (ms) => {
      idle.push(ms);
      // Time spent waiting for I/O is not charged as slice work.
      time += 100;
      return Promise.resolve();
    },
    () => time,
  );
  assertEquals(batches, [[0], [1, 2], [3], [4, 5], [6]]);
  assertEquals(idle, [3, 24, 3, 6, 3]);
});

Deno.test("startup publishes a full packet, yields and never publishes a retired packet", async () => {
  const controller = new AbortController();
  const released = Promise.withResolvers<void>();
  const parked = Promise.withResolvers<void>();
  const events: (readonly number[] | string)[] = [];
  const applying = applyStartupChunks(
    [1, 2, 3],
    { maxRows: 2, budgetMs: 4, cpu: 0.25 },
    controller.signal,
    (rows) => {
      events.push(rows);
    },
    () => {
      parked.resolve();
      return released.promise;
    },
  );
  await parked.promise;
  events.push("interactive");
  controller.abort();
  released.resolve();
  await assertRejects(() => applying, DOMException);
  assertEquals(events, [[1], "interactive"]);
});

Deno.test("startup adapts to serving work, not the held worker commit", async function adaptsAfterWorkerAcknowledgement() {
  const held = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  const packets: (readonly number[])[] = [];
  const sequence: string[] = [];
  const idle: number[] = [];
  let clock = 0;
  const running = applyStartupChunks(
    [1, 2, 3],
    { maxRows: 2, budgetMs: 4, cpu: 0.25 },
    new AbortController().signal,
    async function writeAndPublish(rows) {
      if (rows[0] === 1) {
        received.resolve();
        await held.promise;
      }
      packets.push(rows);
      sequence.push("published");
      return rows.length;
    },
    function observeYield(ms) {
      idle.push(ms);
      return Promise.resolve();
    },
    () => clock,
  );
  await received.promise;
  assertEquals(packets, []);
  sequence.push("local read answered");
  clock += 180;
  held.resolve();
  await running;
  assertEquals(sequence, ["local read answered", "published", "published"]);
  assertEquals(packets, [[1], [2, 3]]);
  assertEquals(idle, [3, 6]);
});
