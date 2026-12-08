// SPDX-License-Identifier: LGPL-3.0-only
import { setImmediate, setTimeout } from "node:timers/promises";

/** Input page boundaries don't determine the serving-isolate write budget. */
export function* startupHistory<T>(pages: Iterable<readonly T[]>): Iterable<T> {
  for (const page of pages) yield* page;
}

/** Timers run before polling I/O. Resume catch-up on the check phase, after
 * the I/O wake, rather than letting a resolved timer resume the next write. */
export async function yieldStartupTurn(
  idleMs = 0,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await setTimeout(idleMs, undefined, { signal });
    await setImmediate(undefined, { signal });
  } catch (cause) {
    signal?.throwIfAborted();
    throw cause;
  }
}

interface StartupBudget {
  maxRows: number;
  budgetMs: number;
  cpu: number;
}

/** Each apply commits and publishes one slice; nothing stays open across I/O. */
export async function applyStartupChunks<T>(
  rows: Iterable<T>,
  budget: StartupBudget,
  signal: AbortSignal,
  apply: (rows: readonly T[]) => void,
  yieldTurn: (idleMs: number, signal: AbortSignal) => Promise<void> =
    yieldStartupTurn,
  now: () => number = () => performance.now(),
): Promise<void> {
  let limit = 1;
  let batch: T[] = [];
  let started = now();
  const finish = async () => {
    apply(batch);
    // Include publication observers queued by apply in the work sample. This
    // is accounting, not the yield: the timer and I/O check below do that.
    await Promise.resolve();
    const work = now() - started;
    const measured = work > 0
      ? Math.floor(batch.length * budget.budgetMs / work)
      : budget.maxRows;
    // Grow gradually, but shrink immediately when the work gets more costly.
    limit = Math.max(1, Math.min(limit * 2, budget.maxRows, measured));
    batch = [];
    // This is background work: pay the same duty budget as digest work and
    // leave socket polling and response delivery ahead of the next slice.
    await yieldTurn(work * (1 / budget.cpu - 1), signal);
    signal.throwIfAborted();
    started = now();
  };
  for (const row of rows) {
    signal.throwIfAborted();
    batch.push(row);
    if (batch.length !== limit) continue;
    await finish();
  }
  signal.throwIfAborted();
  if (batch.length) await finish();
}
