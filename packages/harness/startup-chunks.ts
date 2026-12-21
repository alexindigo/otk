// SPDX-License-Identifier: LGPL-3.0-only
import { runServingTurn, waitServingDuty } from "./serving-turn.ts";

/** Input page boundaries don't determine the serving-isolate write budget. */
export function* startupHistory<T>(pages: Iterable<readonly T[]>): Iterable<T> {
  for (const page of pages) yield* page;
}

interface StartupBudget {
  maxRows: number;
  budgetMs: number;
  cpu: number;
}

/** The legacy synchronous path measures staging, transaction and publication
 * together. Async owners supply measured serving work at both sides of the
 * worker acknowledgement; the thread waiting for it is not executing a slice. */
export async function applyStartupChunks<T>(
  rows: Iterable<T>,
  budget: StartupBudget,
  signal: AbortSignal,
  apply: (rows: readonly T[]) => void | Promise<number>,
  waitDuty: (idleMs: number, signal: AbortSignal) => Promise<void> =
    waitServingDuty,
  now: () => number = () => performance.now(),
  state?: { limit: number },
): Promise<void> {
  let limit = Math.max(1, Math.min(budget.maxRows, state?.limit ?? 1));
  const input = rows[Symbol.iterator]();
  let done = false;
  try {
    while (!done) {
      const { batch, started, assembly, applied } = await runServingTurn(
        function applyStartupSlice() {
          const started = now();
          const batch: T[] = [];
          while (batch.length < limit) {
            signal.throwIfAborted();
            const row = input.next();
            if (row.done) {
              done = true;
              break;
            }
            batch.push(row.value);
          }
          const assembly = now() - started;
          return {
            batch,
            started,
            assembly,
            applied: batch.length ? apply(batch) : undefined,
          };
        },
        signal,
      );
      if (!batch.length) break;
      const measuredServing = applied instanceof Promise
        ? await applied
        : undefined;
      // Observer microtasks queued by apply run before this sample. Suspending
      // for the worker is excluded because it returns its own serving sample.
      const work = measuredServing === undefined
        ? now() - started
        : assembly + measuredServing;
      const measured = work > 0
        ? Math.floor(batch.length * budget.budgetMs / work)
        : budget.maxRows;
      // Grow gradually, but shrink immediately when work gets more costly.
      limit = Math.max(1, Math.min(limit * 2, budget.maxRows, measured));
      if (state) state.limit = limit;
      // Preserve the duty budget. The owner, not this wait, admits each slice.
      await waitDuty(work * (1 / budget.cpu - 1), signal);
      signal.throwIfAborted();
    }
  } finally {
    if (!done) input.return?.();
  }
}
