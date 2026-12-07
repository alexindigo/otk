// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { ManualClock } from "../../../tests/support/manual-clock.ts";
import { createLiveClock, observeLiveSeconds } from "../clock.ts";
import { retryTimingLabel } from "../format.ts";

Deno.test("trail, shell popover and Work share one reader-counted second clock", () => {
  const time = new ManualClock();
  using _timers = time.install();
  const trail: number[] = [], popover: number[] = [], work: number[] = [];
  const owner = createLiveClock((now) => work.push(now));
  assertEquals(time.pending, 0);
  const leaveTrail = observeLiveSeconds((now) => trail.push(now));
  const leavePopover = observeLiveSeconds((now) => popover.push(now));
  const leaveWork = owner.retain();
  assertEquals([trail.length, popover.length, work.length], [1, 1, 1]);
  assertEquals(time.pending, 1);
  time.advanceTo(1000);
  assertEquals([trail.length, popover.length, work.length], [2, 2, 2]);
  // Initial samples belong to separate admissions; the tick is shared.
  assertEquals(trail[1], popover[1]);
  assertEquals(popover[1], work[1]);
  leavePopover();
  leavePopover();
  leaveTrail();
  time.advanceTo(2000);
  assertEquals([trail.length, popover.length, work.length], [2, 2, 3]);
  assertEquals(time.pending, 1);
  leaveWork();
  assertEquals(time.pending, 0);
});

Deno.test("retry speech keeps the attempt and optional cause and remaining time", () => {
  assertEquals(retryTimingLabel({ attempt: 1 }, 0), "Retrying: attempt 1");
  assertEquals(
    retryTimingLabel({ attempt: 2, message: "busy", next: 5000 }, 2000),
    "Retrying: attempt 2. busy. Next attempt in 3 seconds",
  );
});
