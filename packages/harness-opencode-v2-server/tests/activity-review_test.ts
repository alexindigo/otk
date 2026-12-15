// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { reviewActivity } from "../activity-review.ts";

Deno.test("V2 reviews live activity serially and drops a pending review after cancellation", async function reviewUntilAborted() {
  const controller = new AbortController();
  const secondWait = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let waits = 0;
  let checks = 0;
  const review = reviewActivity(controller.signal, async function check() {
    checks++;
    entered.resolve();
    await release.promise;
  }, function wait(signal) {
    assertStrictEquals(signal, controller.signal);
    if (++waits === 1) return Promise.resolve();
    secondEntered.resolve();
    return secondWait.promise;
  });
  await entered.promise;
  assertEquals([waits, checks], [1, 1]);
  release.resolve();
  await secondEntered.promise;
  assertEquals([waits, checks], [2, 1]);
  controller.abort();
  secondWait.resolve();
  await review;
  assertEquals(checks, 1);
});

Deno.test("V2 wakes the real activity review wait on stream cancellation", async function cancelReviewTimer() {
  const controller = new AbortController();
  const review = reviewActivity(controller.signal, function check() {
    throw new Error("An aborted stream must not review activity");
  });
  controller.abort();
  await review;
});
