// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DigestBridge } from "../../../core/digest/bridge.ts";
import { cfg } from "../../support/config.ts";

Deno.test("dirty invalidations queued during reader replacement are delivered to the replacement worker", async function testDirtyReplacement() {
  const OriginalWorker = globalThis.Worker;
  const workers: FakeWorker[] = [];

  class FakeWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    posted: Record<string, unknown>[] = [];
    terminated = false;
    run = "";

    constructor(_url: string | URL, _options?: WorkerOptions) {
      workers.push(this);
    }

    postMessage(data: Record<string, unknown>) {
      this.posted.push(data);
      if (data.t === "start") {
        this.run = String(data.run);
        queueMicrotask(() => {
          this.emit({ t: "accepted", run: this.run, id: data.id });
        });
      } else if (data.t === "stop") {
        queueMicrotask(() => {
          this.emit({ t: "stopped", run: this.run, id: data.id });
        });
      } else if (data.t === "dirty" && workers.indexOf(this) === 1) {
        queueMicrotask(() => {
          this.emit({ t: "accepted", run: this.run, id: data.id });
        });
      }
    }

    emit(data: Record<string, unknown>) {
      this.onmessage?.({ data } as MessageEvent);
    }

    terminate() {
      this.terminated = true;
    }
  }

  const statePath = await Deno.makeTempDir({ prefix: "dirty-replace-" });
  const settings = cfg();
  (globalThis as unknown as { Worker: typeof Worker }).Worker =
    FakeWorker as unknown as typeof Worker;
  const bridge = new DigestBridge({
    statePath,
    provider: "fixture",
    policy: { ...settings.digest, retryms: 10 },
    publish() {},
    diagnostic() {},
  });
  try {
    await bridge.start();
    assertEquals(workers.length, 1);
    bridge.observe(0, [{ sessionID: "s1", revision: 1, reason: "metadata" }]);
    // Let the microtask scheduler post the first dirty batch to worker 0.
    await new Promise((r) => setTimeout(r, 10));
    const firstDirty = workers[0].posted.filter((m) => m.t === "dirty");
    assertEquals(firstDirty.length, 1);

    // Trigger reader replacement while the dirty request is still in flight.
    workers[0].emit({ t: "reader.changed", run: workers[0].run, id: 0 });
    await new Promise((r) => setTimeout(r, 30));

    assertEquals(workers.length, 2);
    // Worker 0 must NOT have received a second dirty request while replacing.
    assertEquals(
      workers[0].posted.filter((m) => m.t === "dirty").length,
      1,
    );
    // Worker 1 MUST receive the requeued dirty invalidation after starting.
    const secondDirty = workers[1].posted.filter((m) => m.t === "dirty");
    assertEquals(secondDirty.length, 1);
  } finally {
    await bridge.stop();
    (globalThis as unknown as { Worker: typeof Worker }).Worker =
      OriginalWorker;
    await Deno.remove(statePath, { recursive: true });
  }
});
