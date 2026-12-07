// SPDX-License-Identifier: LGPL-3.0-only

async function installManualClock(module: string) {
  let now = 0;
  const pending: MessageEvent[] = [];
  function bufferDuringImport(event: MessageEvent) {
    event.stopImmediatePropagation();
    pending.push(event);
  }

  Object.defineProperty(performance, "now", { value: () => now });
  globalThis.addEventListener("message", bufferDuringImport);
  await import(module);
  globalThis.removeEventListener("message", bufferDuringImport);
  const receiveWorker: (event: MessageEvent) => void = globalThis.onmessage!;
  function receive(event: MessageEvent) {
    if (event.data?.t !== "test.clock") {
      receiveWorker(event);
      return;
    }
    now = event.data.now;
    globalThis.postMessage({ t: "test.clock", now });
  }
  globalThis.onmessage = receive;
  for (const event of pending) receive(event);
}

// Install before loading the real module. Only this isolate's monotonic clock
// is controlled; native I/O, serving-side clocks and timers remain real.
await installManualClock(new URL(import.meta.url).searchParams.get("worker")!);
