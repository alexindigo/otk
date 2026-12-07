// SPDX-License-Identifier: LGPL-3.0-only

/** Finish a bounded packet, then let already-ready interactive work run. */
export async function applyStartupChunks<T>(
  rows: Iterable<T>,
  limit: number,
  signal: AbortSignal,
  apply: (rows: readonly T[]) => void,
  yieldTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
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
