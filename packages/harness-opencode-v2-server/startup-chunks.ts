// SPDX-License-Identifier: LGPL-3.0-only
function yieldBatchTurn(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/** Finish a bounded packet, then let already-ready interactive work run. */
export async function applyStartupChunks<T>(
  rows: Iterable<T>,
  limit: number,
  signal: AbortSignal,
  apply: (rows: readonly T[]) => void,
  yieldTurn: () => Promise<void> = yieldBatchTurn,
): Promise<void> {
  let batch: T[] = [];
  for (const row of rows) {
    signal.throwIfAborted();
    batch.push(row);
    if (batch.length !== limit) continue;
    apply(batch);
    batch = [];
    await yieldTurn();
  }
  signal.throwIfAborted();
  if (batch.length) apply(batch);
}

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
