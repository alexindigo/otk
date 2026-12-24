// SPDX-License-Identifier: LGPL-3.0-only
import {
  AdapterError,
  type AdapterEvent,
  createStartScope,
  type EventEnvelope,
  eventLimits,
} from "../mod.ts";

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const connected: AdapterEvent = { type: "status", state: "connected" };

/** A scope whose consumer takes an event only when `next()` is called. */
function slowScope(highWaterMark?: number) {
  const consumed: EventEnvelope[] = [];
  const waiting: (() => void)[] = [];
  const scope = createStartScope(
    (entry) =>
      new Promise((resolve) =>
        waiting.push(() => {
          consumed.push(entry);
          resolve();
        })
      ),
    { highWaterMark },
  );
  async function next(count = 1) {
    for (; count > 0; count--) {
      waiting.shift()!();
      await settle();
    }
  }
  function fill(count: number) {
    return Array.from({ length: count }, () => scope.sink.emit(connected));
  }
  return { scope, consumed, next, fill };
}

/** Lets every promise reaction that is due run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function observed(ready: Promise<void> | undefined) {
  expect(ready, "The receipt asks for no wait");
  const state = { settled: false };
  void ready.then(() => state.settled = true);
  return state;
}

Deno.test("start revocation fences the sink synchronously after monotonic sequences", () => {
  const envelopes: EventEnvelope[] = [];
  const scope = createStartScope((event) => void envelopes.push(event));
  const seq = () => scope.sink.seq;
  expect(
    scope.sink.emit(connected).seq === -1,
    "An unbound sink published an envelope",
  );
  const start = scope.begin();
  expect(
    scope.sink.startToken === start.startToken && seq() === 0,
    "Sink did not bind to the start",
  );
  const first = scope.sink.emit(connected);
  expect(
    first.seq === 1 && first.ready === undefined && envelopes[0]?.seq === 1,
    "The first event was not consumed at once with sequence 1",
  );
  expect(
    scope.sink.emit({ type: "status", state: "reconnecting" }).seq === 2 &&
      seq() === 2,
    "Sequence was not monotonic",
  );
  start.revoke();
  expect(start.revoked && start.signal.aborted, "Start was not revoked");
  expect(
    scope.sink.emit(connected).seq === -1,
    "Revocation did not synchronously fence the sink",
  );
  start.revoke();
  expect(
    envelopes.length === 2 &&
      envelopes.every((entry) => entry.startToken === start.startToken),
    "Revocation leaked an envelope",
  );
});

Deno.test("a consumer that loses an event ends the start instead of hiding the loss", async () => {
  for (const later of [false, true]) {
    const cause = new Error("Consumer failed");
    const seen: number[] = [];
    const scope = createStartScope(({ seq }) => {
      seen.push(seq);
      if (seq !== 1) return;
      if (later) return Promise.reject(cause);
      throw cause;
    });
    const start = scope.begin();
    expect(
      scope.sink.emit(connected).seq === 1,
      "Only a revoked start may refuse an event",
    );
    const second = scope.sink.emit(connected).seq;
    await settle();
    const { reason } = start.signal;
    expect(
      reason instanceof AdapterError && reason.category === "internal" &&
        reason.cause === cause,
      `The start ended with ${reason}`,
    );
    expect(
      second === (later ? 2 : -1) && seen.length === (later ? 2 : 1),
      `The event after the lost one got ${second}`,
    );
  }
});

Deno.test("a receipt asks to wait at the high-water mark until below the low one", async () => {
  const { scope, consumed, next, fill } = slowScope();
  scope.begin();
  expect(
    scope.limits.high === 256 && scope.limits.low === 128,
    "Unexpected default limits",
  );
  const receipts = fill(258);
  expect(
    receipts.findIndex(({ ready }) => ready) === 255 &&
      receipts[255].ready === receipts[257].ready,
    "Backpressure did not start at 256 unconsumed events",
  );
  const pending = observed(receipts[255].ready);
  await next(130);
  expect(!pending.settled, "ready resolved with 128 events unconsumed");
  await next();
  expect(pending.settled, "ready did not resolve with 127 events unconsumed");
  expect(!fill(1)[0].ready, "A drained sink still asks to wait");
  await next(128);
  expect(
    consumed.map(({ seq }) => seq).join() ===
      Array.from({ length: 259 }, (_, index) => index + 1).join(),
    "Events were dropped or reordered",
  );
});

Deno.test("the high-water mark is an option; the other limits follow it", () => {
  expect(
    JSON.stringify([1, 5, undefined].map(eventLimits)) === JSON.stringify([
      { high: 1, low: 1, revoke: 8 },
      { high: 5, low: 2, revoke: 40 },
      { high: 256, low: 128, revoke: 2048 },
    ]),
    "Unexpected limits",
  );
  for (const mark of [0, -1, 1.5, NaN]) {
    let thrown: unknown;
    try {
      eventLimits(mark);
    } catch (error) {
      thrown = error;
    }
    expect(thrown instanceof RangeError, `${mark} was accepted`);
  }
});

Deno.test("events emitted while one is consumed are queued in order", () => {
  const seen: string[] = [];
  const scope = createStartScope(({ seq, event }) => {
    seen.push(`begin ${seq}`);
    if (event.type === "status" && event.state === "unavailable") {
      const nested = [scope.sink.emit(connected), scope.sink.emit(connected)];
      seen.push(`queued ${nested.map((receipt) => receipt.seq)}`);
    }
    seen.push(`end ${seq}`);
  });
  scope.begin();
  const outer = scope.sink.emit({ type: "status", state: "unavailable" });
  expect(
    outer.seq === 1 && scope.sink.emit(connected).seq === 4,
    "A nested event took another event's sequence",
  );
  expect(
    seen.join() ===
      "begin 1,queued 2,3,end 1,begin 2,end 2,begin 3,end 3,begin 4,end 4",
    `Events were nested: ${seen}`,
  );
});

Deno.test("an adapter that never waits is revoked at eight times the mark, losing nothing", async () => {
  const { scope, consumed, next, fill } = slowScope(4);
  const start = scope.begin();
  const receipts = fill(33);
  expect(
    receipts.map(({ seq }) => seq).join() ===
      [...Array.from({ length: 32 }, (_, index) => index + 1), -1].join(),
    "The start was not revoked by its 32nd unconsumed event",
  );
  const { reason } = start.signal;
  expect(
    start.revoked && reason instanceof AdapterError &&
      reason.category === "protocol",
    `The start was revoked with ${reason}`,
  );
  await next(32);
  expect(consumed.length === 32, "Revocation dropped accepted events");
});

Deno.test("a pending ready settles on stop and on revocation", async () => {
  const { scope, fill } = slowScope(2);
  const first = scope.begin();
  const stopping = observed(fill(2)[1].ready);
  first.beginStop();
  await settle();
  expect(stopping.settled, "stop() would hang an adapter that waits");
  const late = fill(1)[0];
  expect(
    late.seq === 3 && !late.ready,
    "An event during stop() was refused or asked to wait",
  );
  first.revoke();
  const second = scope.begin();
  const revoked = observed(fill(2)[1].ready);
  second.revoke();
  await settle();
  expect(revoked.settled, "Revocation left an adapter waiting");
});

Deno.test("a slow consumer finishes one start before the next", async () => {
  const { scope, consumed, next, fill } = slowScope(2);
  scope.begin("first").revoke();
  const first = scope.begin("second");
  fill(2);
  first.revoke();
  scope.begin("third");
  const receipts = fill(2);
  expect(
    !receipts[0].ready && receipts[1].ready,
    "Events of the old start count against the new one",
  );
  await next(4);
  expect(
    consumed.map((entry) => `${entry.startToken}:${entry.seq}`).join() ===
      "second:1,second:2,third:1,third:2",
    "Envelopes crossed starts",
  );
});

Deno.test("the stable sink re-binds to each start with a fresh sequence", () => {
  const envelopes: EventEnvelope[] = [];
  const scope = createStartScope((event) => void envelopes.push(event));
  const { sink } = scope;
  const first = scope.begin("first");
  sink.emit({ type: "status", state: "connected" });
  sink.emit({ type: "status", state: "reconnecting" });
  let overlapping: unknown;
  try {
    scope.begin("overlap");
  } catch (error) {
    overlapping = error;
  }
  expect(overlapping, "A second start was bound before revocation");
  first.revoke();
  const second = scope.begin("second");
  expect(
    scope.current === second && sink.startToken === "second" &&
      sink.seq === 0,
    "The facade kept the revoked start",
  );
  expect(
    sink.emit(connected).seq === 1,
    "The new start did not restart its sequence",
  );
  expect(first.signal.aborted, "Old start signal was reset");
  expect(
    envelopes.map((entry) => `${entry.startToken}:${entry.seq}`).join(",") ===
      "first:1,first:2,second:1",
    "Envelopes crossed starts",
  );
});
