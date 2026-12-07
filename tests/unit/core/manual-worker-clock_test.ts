// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { startWithManualWorkerClock } from "../../fixtures/core/manual-worker-clock.ts";
import { waitFor } from "../../support/opencode.ts";
import { test } from "../../support/resources.ts";

test("manual clock fences worker messages without forwarding clock controls", async () => {
  const WorkerBefore = globalThis.Worker;
  const module = new URL(
    "../../fixtures/core/manual-clock-probe.ts",
    import.meta.url,
  );
  const { value: worker, advanceTo } = await startWithManualWorkerClock(
    module,
    () => new Worker(module, { type: "module" }),
  );
  const times: number[] = [];
  worker.onmessage = ({ data }) => times.push(data);
  try {
    assertEquals(globalThis.Worker, WorkerBefore);
    worker.postMessage("before advance");
    await advanceTo(137);
    worker.postMessage("after advance");
    await advanceTo(137); // Fence without moving virtual time.
    worker.postMessage("after fence");
    await waitFor(() => times.length, (count) => count >= 3);
    assertEquals(times, [0, 137, 137]);
  } finally {
    worker.terminate();
  }
});
