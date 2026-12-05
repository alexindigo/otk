// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createPresentationDeadline } from "../presentation-deadline.ts";

Deno.test("a replaced or released deadline cannot retire the current publication", () => {
  let now = 0;
  const callbacks: (() => void)[] = [];
  const cancelled: number[] = [];
  const deadline = createPresentationDeadline({
    now: () => now,
    schedule(run) {
      const index = callbacks.push(run) - 1;
      return () => cancelled.push(index);
    },
  });
  let shown = "first";
  deadline.arm(1500, () => shown = "");
  now = 1000;
  shown = "second";
  deadline.arm(1500, () => shown = "");
  now = 1500;
  callbacks[0]();
  callbacks[1]();
  assertEquals(shown, "second");
  now = 2500;
  callbacks[2]();
  assertEquals(shown, "");
  shown = "third";
  deadline.arm(1500, () => shown = "");
  deadline.cancel();
  now = 5000;
  callbacks[3]();
  assertEquals(shown, "third");
  assertEquals(cancelled, [0, 2, 3]);
  assertEquals(deadline.active, false);
});
