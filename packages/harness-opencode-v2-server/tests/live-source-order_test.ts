// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { nextLiveSourceOrder } from "../transcript.ts";

Deno.test("nextLiveSourceOrder keeps unsequenced live events above acquired SQL baselines", () => {
  let rev = 0;
  const nextRev = () => ++rev;

  assertEquals(
    nextLiveSourceOrder({ source: "sql:44", order: 4230.5 }, 4233, nextRev),
    4233,
  );
  // Without a durable sequence, never fall back below the SQL baseline order.
  assertEquals(
    nextLiveSourceOrder(
      { source: "sql:44", order: 4230.5 },
      undefined,
      nextRev,
    ),
    4231,
  );
  assertEquals(
    nextLiveSourceOrder({ source: "api:1", order: 12 }, undefined, nextRev),
    13,
  );
  // Without any baseline, fall back to the monotonic local revision counter.
  assertEquals(nextLiveSourceOrder(undefined, undefined, nextRev), 2);
});
