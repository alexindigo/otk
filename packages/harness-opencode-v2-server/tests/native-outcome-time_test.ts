// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { outcomeTime } from "../native-outcome-time.ts";

Deno.test("native outcome timestamps come from the first proven clock class", function testNativeOutcomeTime() {
  assertEquals(outcomeTime({ completed: 0, error: 5, parts: [9], event: 10 }), {
    state: "known",
    at: 0,
    source: "completed",
  });
  assertEquals(
    outcomeTime({ completed: NaN, error: -1, parts: [2, 3], event: 9 }),
    {
      state: "known",
      at: 3,
      source: "part",
    },
  );
  assertEquals(outcomeTime({ event: 9 }), {
    state: "known",
    at: 9,
    source: "event",
  });
  assertEquals(outcomeTime({}).state, "unknown");
});
