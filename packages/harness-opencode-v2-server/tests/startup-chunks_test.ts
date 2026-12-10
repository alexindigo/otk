// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { applyStartupChunks, startupHistory } from "../startup-chunks.ts";
import { runServingTurn } from "@otk/harness";

function socketProbe(order: string[], hold?: Promise<void>) {
  const entered = Promise.withResolvers<void>();
  const handled = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async function answerProbe(_request, info) {
      void info.completed.then(function onWritten() {
        order.push("socket write");
        written.resolve();
      }, written.reject);
      order.push("request");
      entered.resolve();
      if (hold) await hold;
      // Deno's static-response fast path reports completion at handoff to the
      // HTTP writer. A closed stream with ready bytes observes its write end.
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(new TextEncoder().encode('{"ok":true}'));
          stream.close();
        },
      });
      const response = new Response(body, {
        headers: { "content-type": "application/json" },
      });
      order.push("handler completed");
      handled.resolve();
      return response;
    },
  );
  async function drainAnswer() {
    const response = await fetch(`http://127.0.0.1:${server.addr.port}`);
    assertEquals(await response.json(), { ok: true });
  }
  const answer = drainAnswer();
  void answer.catch(() => {});
  void written.promise.catch(() => {});
  return { server, entered, handled, written, answer };
}

Deno.test("a ready interactive answer is written before the next startup packet", async function readyWriteBeforePacket() {
  const order: string[] = [];
  const probe = socketProbe(order);
  try {
    // Join the handler result, not the transport write or the client's read.
    await probe.handled.promise;
    assertEquals(order, ["request", "handler completed"]);
    await runServingTurn(() => order.push("next packet"));
    await probe.written.promise;
    await probe.answer;
    assertEquals(order, [
      "request",
      "handler completed",
      "socket write",
      "next packet",
    ]);
  } finally {
    await probe.server.shutdown();
  }
});

Deno.test("an unfinished interactive handler does not block the next startup packet", async function pendingHandlerDoesNotBlock() {
  const order: string[] = [];
  const release = Promise.withResolvers<void>();
  const probe = socketProbe(order, release.promise);
  try {
    await probe.entered.promise;
    await runServingTurn(() => order.push("next packet"));
    assertEquals(order, ["request", "next packet"]);
    release.resolve();
    await probe.written.promise;
    await probe.answer;
    assertEquals(order, [
      "request",
      "next packet",
      "handler completed",
      "socket write",
    ]);
  } finally {
    release.resolve();
    await probe.server.shutdown();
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
