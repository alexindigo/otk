// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createEventOutlet, settledOrAborted } from "../mod.ts";

/** Lets every promise reaction that is due run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A sink that asks to wait after each event named in `pressing`. */
function fixture(...pressing: number[]) {
  const sent: number[] = [];
  const asked: (() => void)[] = [];
  const lifetime = new AbortController();
  const outlet = createEventOutlet((event: number) => {
    sent.push(event);
    if (!pressing.includes(event)) return {};
    const { promise, resolve } = Promise.withResolvers<void>();
    asked.push(resolve);
    return { ready: promise };
  }, lifetime.signal);
  return { sent, asked, lifetime, outlet };
}

Deno.test("an outlet sends at once until the sink asks to wait, then holds events in order", async () => {
  const { sent, asked, outlet } = fixture(2, 4);
  outlet.emit(1);
  assertEquals([sent, outlet.ready], [[1], undefined]);
  for (const event of [2, 3, 4, 5]) outlet.emit(event);
  assertEquals(sent, [1, 2]);
  const { ready } = outlet;
  let readable = false;
  void ready?.then(() => readable = true);
  asked[0]();
  await settle();
  assertEquals([sent, readable], [[1, 2, 3, 4], false]);
  outlet.emit(6);
  asked[1]();
  await settle();
  assertEquals([sent, readable, outlet.ready], [
    [1, 2, 3, 4, 5, 6],
    true,
    undefined,
  ]);
});

Deno.test("an ended start releases its reader and sends nothing more", async () => {
  const { sent, asked, lifetime, outlet } = fixture(1);
  outlet.emit(1);
  outlet.emit(2);
  const { ready } = outlet;
  lifetime.abort();
  await ready;
  asked[0]();
  outlet.emit(3);
  await settle();
  assertEquals([sent, outlet.ready], [[1], undefined]);
});

Deno.test("settledOrAborted ends with the work, however it settles, or with the signal", async () => {
  const lifetime = new AbortController();
  await settledOrAborted(Promise.resolve(), lifetime.signal);
  await settledOrAborted(Promise.reject(new Error("no")), lifetime.signal);
  const forever = new Promise(() => {});
  const waiting = settledOrAborted(forever, lifetime.signal);
  lifetime.abort();
  await waiting;
  await settledOrAborted(forever, lifetime.signal);
});
