// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Deadline } from "../deadline.ts";
import { fakeScheduler } from "./agent-script.ts";

Deno.test("ACP deadline resets, pauses, resumes the remaining budget and clears", () => {
  const time = fakeScheduler();
  const expired: string[] = [];
  const deadline = new Deadline(
    20,
    () => expired.push("expired"),
    time.scheduler,
  );
  deadline.reset();
  time.advance(15);
  deadline.reset();
  time.advance(5);
  deadline.pause();
  assertEquals(time.timers(), 0);
  time.advance(500);
  deadline.resume();
  time.advance(14);
  assertEquals(expired, []);
  time.advance(1);
  assertEquals(expired, ["expired"]);
  deadline.reset();
  deadline.clear();
  assertEquals(time.timers(), 0);
  time.advance(500);
  assertEquals(expired, ["expired"]);
});

Deno.test("ACP deadline checks slices and gives a full interval after suspension", () => {
  const time = fakeScheduler();
  let elapsed = false;
  const deadline = new Deadline(90_000, () => elapsed = true, time.scheduler);
  deadline.reset();
  time.advance(30_000);
  time.suspend(600_000);
  assertEquals(elapsed, false);
  time.advance(89_999);
  assertEquals(elapsed, false);
  time.advance(1);
  assertEquals(elapsed, true);
  assertEquals(time.timers(), 0);
});
