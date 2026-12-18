// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { setImmediate, setTimeout } from "node:timers";
import { assertServingTurn, runServingTurn } from "../mod.ts";
import { handoffServingTurn } from "../serving-turn.ts";

Deno.test("the serving handoff arms its wake after publication observers release the check phase", async function handoffAfterObservers() {
  const events: string[] = [];
  const observers = Promise.withResolvers<void>();
  let first = true;
  const pending = handoffServingTurn(
    () => {
      events.push("check");
      if (first) {
        first = false;
        return observers.promise;
      }
      return Promise.resolve();
    },
    () => {
      events.push("timer");
      return Promise.resolve();
    },
  );
  try {
    assertEquals(events, ["check"]);
  } finally {
    observers.resolve();
    await pending;
  }
  assertEquals(events, ["check", "timer", "check"]);
});

Deno.test("serving turns interleave sources with a timer and check handoff", async function interleaveSources() {
  const events: string[] = [];
  const history = runServingTurn(() => {
    assertServingTurn();
    events.push("history");
    setTimeout(() => {
      events.push("timer");
      setImmediate(() => events.push("check"));
    }, 0);
  });
  const seed = runServingTurn(() => {
    assertServingTurn();
    events.push("seed");
  });
  await Promise.all([history, seed]);
  assertEquals(events, ["history", "timer", "check", "seed"]);
  assertThrows(assertServingTurn, Error, "outside a serving turn");
});

Deno.test("a held worker does not keep the serving turn while a seed advances", async function seedWhileWorkerHeld() {
  const worker = Promise.withResolvers<void>();
  const staged = Promise.withResolvers<void>();
  const events: string[] = [];
  async function history() {
    const { ack } = await runServingTurn(() => {
      events.push("plan");
      staged.resolve();
      return { ack: worker.promise };
    });
    await ack;
    await runServingTurn(() => events.push("publish"));
  }
  const pending = history();
  await staged.promise;
  try {
    await runServingTurn(() => events.push("seed"));
    assertEquals(events, ["plan", "seed"]);
  } finally {
    worker.resolve();
    await pending;
  }
  assertEquals(events, ["plan", "seed", "publish"]);
});

Deno.test("queued cancellation skips the callback and preserves the next serving turn", async function skipCancelledTurn() {
  const controller = new AbortController();
  const events: string[] = [];
  const first = runServingTurn(() => {
    events.push("first");
    controller.abort(new Error("retired"));
  });
  const cancelled = runServingTurn(
    () => events.push("retired"),
    controller.signal,
  );
  const last = runServingTurn(() => events.push("last"));
  await assertRejects(() => cancelled, Error, "retired");
  await Promise.all([first, last]);
  assertEquals(events, ["first", "last"]);
});

Deno.test("serving turn list advances FIFO despite a callback error", async function fifoAfterError() {
  const events: number[] = [];
  const first = runServingTurn(() => events.push(1));
  const failed = runServingTurn(() => {
    events.push(2);
    throw new Error("failed slice");
  });
  const third = runServingTurn(() => events.push(3));
  await assertRejects(() => failed, Error, "failed slice");
  assertEquals(await Promise.all([first, third]), [1, 3]);
  assertEquals(events, [1, 2, 3]);
});
