// SPDX-License-Identifier: LGPL-3.0-only

/** A subscribed native stream can miss a finish without disconnecting.
 * Recheck only while the adapter has live work to validate. The timer is not
 * a lease: elapsed time alone can never retire work. */
export async function reviewActivity(
  signal: AbortSignal,
  check: () => void | Promise<void>,
  intervalMs = 8_000,
): Promise<void> {
  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, intervalMs);
      signal.addEventListener("abort", done, { once: true });
    });
    if (!signal.aborted) await check();
  }
}

/** Single-in-flight serialized review guard decoupled from live EventRefresh. */
export function createSerializedReview(
  parentSignal: AbortSignal,
  run: (signal: AbortSignal, current: () => boolean) => Promise<void>,
): {
  run(): Promise<void>;
  cancel(): void;
  readonly active: Promise<void> | undefined;
} {
  const controller = new AbortController();
  const signal = AbortSignal.any([parentSignal, controller.signal]);
  let inFlight: Promise<void> | undefined;
  return {
    get active() {
      return inFlight;
    },
    run() {
      if (signal.aborted) return Promise.resolve();
      if (inFlight) return inFlight;
      const current = () => !signal.aborted;
      const task = Promise.resolve()
        .then(() => run(signal, current))
        .finally(() => {
          if (inFlight === task) inFlight = undefined;
        });
      inFlight = task;
      return task;
    },
    cancel() {
      controller.abort();
    },
  };
}
