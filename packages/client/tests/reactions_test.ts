// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { createReactions, sameReading } from "../reactions.ts";
import { createState } from "../state.ts";

/** A scheduler the test runs by hand. */
function manualSchedule() {
  const queued: (() => void)[] = [];
  return {
    schedule: (run: () => void) => void queued.push(run),
    queued,
    run() {
      for (const run of queued.splice(0)) run();
    },
  };
}

Deno.test("sameReading compares identities one level deep", () => {
  const shared = { id: 1 };
  assert(sameReading(1, 1));
  assert(sameReading(undefined, undefined));
  assert(sameReading(Number.NaN, Number.NaN));
  assert(sameReading([shared, "a"], [shared, "a"]));
  assert(!sameReading([shared], [{ id: 1 }]));
  assert(!sameReading([1], [1, 2]));
  assert(sameReading({ a: shared, b: 2 }, { a: shared, b: 2 }));
  assert(!sameReading({ a: 1 }, { a: 1, b: undefined }));
  assert(!sameReading({ a: 1, c: 2 }, { a: 1, b: 2 }));
  assert(!sameReading(undefined, { a: 1 }));
  assert(!sameReading([1], { 0: 1 }));
  class Box {
    constructor(readonly v: number) {}
  }
  assert(!sameReading(new Box(1), new Box(1)), "class instances by identity");
});

Deno.test("a reaction applies on its first pass and when its reading changes", () => {
  const clock = manualSchedule();
  const reactions = createReactions(clock.schedule);
  let value: string | undefined = undefined;
  const applied: (string | undefined)[] = [];
  reactions.add({ read: () => value, apply: (v) => void applied.push(v) });
  assertEquals(applied, [], "nothing runs before the scheduled pass");
  clock.run();
  assertEquals(applied, [undefined], "the first pass applies even undefined");
  reactions.notify();
  clock.run();
  assertEquals(applied, [undefined], "an unchanged reading does not apply");
  value = "a";
  reactions.notify();
  clock.run();
  assertEquals(applied, [undefined, "a"]);
});

Deno.test("notifications coalesce into one pass in registration order", () => {
  const clock = manualSchedule();
  const reactions = createReactions(clock.schedule);
  let n = 0;
  const order: string[] = [];
  reactions.add({ read: () => n, apply: () => void order.push("first") });
  reactions.add({ read: () => n, apply: () => void order.push("second") });
  reactions.notify();
  reactions.notify();
  assertEquals(clock.queued.length, 1, "one pass is pending");
  clock.run();
  assertEquals(order, ["first", "second"]);
  n++;
  reactions.notify();
  reactions.notify();
  clock.run();
  assertEquals(order, ["first", "second", "first", "second"]);
});

Deno.test("watched stores notify the scheduler after updates", () => {
  const clock = manualSchedule();
  const reactions = createReactions(clock.schedule);
  const store = reactions.watch(createState)({ count: 0 });
  const seen: number[] = [];
  reactions.add({
    read: () => store.state.count,
    apply: (v) => void seen.push(v),
  });
  clock.run();
  store.update((draft) => void draft.count++);
  assertEquals(clock.queued.length, 1);
  clock.run();
  assertEquals(seen, [0, 1]);
});

Deno.test("a throwing reaction does not stop the others and surfaces after the pass", () => {
  const clock = manualSchedule();
  const reactions = createReactions(clock.schedule);
  const applied: string[] = [];
  reactions.add({
    read: () => 1,
    apply: () => {
      throw new Error("first failed");
    },
  });
  reactions.add({ read: () => 1, apply: () => void applied.push("second") });
  assertThrows(() => clock.run(), Error, "first failed");
  assertEquals(applied, ["second"]);
});

Deno.test("dispose stops passes and releases store subscriptions", () => {
  const clock = manualSchedule();
  const reactions = createReactions(clock.schedule);
  const store = reactions.watch(createState)({ count: 0 });
  const seen: number[] = [];
  reactions.add({
    read: () => store.state.count,
    apply: (v) => void seen.push(v),
  });
  reactions.dispose();
  clock.run();
  store.update((draft) => void draft.count++);
  reactions.notify();
  assertEquals(clock.queued.length, 0, "nothing is scheduled after dispose");
  assertEquals(seen, []);
  reactions.dispose();
});
