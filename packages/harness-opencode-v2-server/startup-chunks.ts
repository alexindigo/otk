// SPDX-License-Identifier: LGPL-3.0-only
export { applyStartupChunks, startupHistory } from "@otk/harness";

/** Run async work across items with a fixed concurrency ceiling, preserving error propagation. */
export async function runBoundedConcurrency<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new TypeError("Invalid concurrency limit");
  }
  if (!items.length) return;
  let index = 0;
  const workerCount = Math.min(limit, items.length);
  const runWorker = async () => {
    while (index < items.length) {
      signal?.throwIfAborted();
      const item = items[index++];
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}
