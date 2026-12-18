// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { probeWarmHistory } from "../../support/startup-health.ts";

Deno.test("warm health keeps probing until completion with zero serving slices", async function probesWithoutHistory() {
  let probes = 0;
  assertEquals(
    await probeWarmHistory({
      probe() {
        probes++;
        return Promise.resolve();
      },
      slices: () => 0,
      done: () => probes === 3,
      signal: new AbortController().signal,
      turn: () => Promise.resolve(),
    }),
    { healthProbes: 3, maxServingSlices: 0 },
  );
});

Deno.test("warm health still rejects an answer at the second serving slice", async function rejectsSecondSlice() {
  let starts = 0;
  await assertRejects(
    () =>
      probeWarmHistory({
        probe() {
          starts = 2;
          return Promise.resolve();
        },
        slices: () => starts,
        done: () => true,
        signal: new AbortController().signal,
      }),
    Error,
    '"crossed":2',
  );
});

Deno.test("warm health permits a real serving slice without requiring one", async function allowsOneSlice() {
  let starts = 10;
  assertEquals(
    await probeWarmHistory({
      probe() {
        starts++;
        return Promise.resolve();
      },
      slices: () => starts,
      done: () => true,
      signal: new AbortController().signal,
    }),
    { healthProbes: 1, maxServingSlices: 1 },
  );
});
