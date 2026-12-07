// SPDX-License-Identifier: LGPL-3.0-only
import { assert } from "@std/assert";
import { waitFor } from "../../support/opencode.ts";

/** Substitute only this worker module and only during construction. */
export async function startWithManualWorkerClock<T>(
  module: URL,
  start: () => T | Promise<T>,
) {
  const NativeWorker = globalThis.Worker;
  let worker: Worker | undefined;
  let acknowledged = -1;
  const bootstrap = new URL("./manual-clock-worker.ts", import.meta.url);
  bootstrap.searchParams.set("worker", module.href);
  class ClockedWorker extends NativeWorker {
    constructor(specifier: string | URL, options?: WorkerOptions) {
      const matches = String(specifier) === module.href;
      super(matches ? bootstrap : specifier, options);
      if (!matches) return;
      worker = this;
      this.addEventListener("message", function receiveClock(event) {
        if (event.data?.t !== "test.clock") return;
        event.stopImmediatePropagation();
        acknowledged = event.data.now;
      });
    }
  }

  globalThis.Worker = ClockedWorker;
  try {
    return { value: await start(), advanceTo };
  } finally {
    globalThis.Worker = NativeWorker;
  }

  async function advanceTo(now: number) {
    assert(worker && Number.isFinite(now) && now >= acknowledged);
    acknowledged = -1;
    worker.postMessage({ t: "test.clock", now });
    // The acknowledgement fences earlier messages from this worker's owner.
    await waitFor(() => acknowledged, (value) => value === now);
  }
}
