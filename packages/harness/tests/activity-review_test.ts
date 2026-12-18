// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createSerializedReview, reviewActivity } from "../activity-review.ts";
import { EventRefresh } from "../event-refresh.ts";
import { ReadAdmission } from "../read-admission.ts";

Deno.test("createSerializedReview runs off EventRefresh so parked review never blocks live session refreshes", async () => {
  const controller = new AbortController();
  const refresh = new EventRefresh(controller.signal, (error) => {
    throw error;
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reviewCalls = 0;
  const review = createSerializedReview(controller.signal, async () => {
    reviewCalls++;
    entered.resolve();
    await release.promise;
  });

  const first = review.run();
  const duplicate = review.run();
  await entered.promise;
  assertEquals(reviewCalls, 1, "concurrent review triggers coalesce");
  assertEquals(first, duplicate);

  // While activity-review is parked, live EventRefresh session refreshes finish immediately.
  const liveDone = Promise.withResolvers<string>();
  refresh.request("session:ses_live", () => {
    liveDone.resolve("green");
    return Promise.resolve();
  });
  assertEquals(await liveDone.promise, "green");
  await Promise.resolve();
  assertEquals(refresh.pressure.active, undefined);

  release.resolve();
  await first;
  review.cancel();
  await refresh.stop();
});

Deno.test("activity lane completes while background ReadAdmission slot is saturated", async () => {
  const gate = new ReadAdmission();
  const controller = new AbortController();
  const releaseBg = await gate.acquire(
    controller.signal,
    true,
    undefined,
    "background",
  );
  try {
    const lanes: string[] = [];
    const timer = new AbortController();
    const loop = reviewActivity(
      timer.signal,
      async () => {
        const release = await gate.acquire(
          timer.signal,
          false,
          undefined,
          "activity",
        );
        lanes.push("activity");
        release();
        timer.abort();
      },
      1,
    );
    await loop;
    assertEquals(lanes, ["activity"]);
  } finally {
    releaseBg();
  }
});
