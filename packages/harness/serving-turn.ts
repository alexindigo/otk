// SPDX-License-Identifier: LGPL-3.0-only
import { setImmediate, setTimeout } from "node:timers/promises";

/** Wait out a producer's adaptive duty budget without admitting any work. */
export async function waitServingDuty(
  idleMs: number,
  signal: AbortSignal,
): Promise<void> {
  try {
    await setTimeout(idleMs, undefined, { signal });
  } catch (cause) {
    signal.throwIfAborted();
    throw cause;
  }
}

/** Reach a macrotask first so the previous publication's observer microtasks
 * finish before arming the timer. Then let polling and the check phase run. */
export async function handoffServingTurn(
  check: () => Promise<unknown> = setImmediate,
  timer: () => Promise<unknown> = () => setTimeout(0),
): Promise<void> {
  await check();
  await timer();
  await check();
}

// One queue per serving isolate (all producers import this same module).
const queue = new Set<() => void>();
let draining = false;
let executing = false;

export function assertServingTurn(): void {
  if (!executing) throw new Error("Startup slice outside a serving turn");
}

async function drainServingTurns(): Promise<void> {
  draining = true;
  try {
    while (queue.size) {
      await handoffServingTurn();
      const next = queue.values().next().value;
      if (!next) break;
      queue.delete(next);
      executing = true;
      try {
        next();
      } finally {
        executing = false;
      }
    }
  } finally {
    draining = false;
  }
}

/** Enqueue a synchronous slice, not a permit. Box any pending I/O and await it
 * outside the callback. A new call always joins the end of the shared queue. */
export function runServingTurn<T>(
  work: () => T & (T extends PromiseLike<unknown> ? never : unknown),
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted();
    function cancel() {
      queue.delete(run);
      reject(signal?.reason);
    }
    function run() {
      signal?.removeEventListener("abort", cancel);
      try {
        signal?.throwIfAborted();
        const value = work();
        if (
          typeof (value as PromiseLike<unknown> | null | undefined)?.then ===
            "function"
        ) {
          throw new TypeError("A serving turn callback must be synchronous");
        }
        resolve(value);
      } catch (error) {
        reject(error);
      }
    }
    queue.add(run);
    signal?.addEventListener("abort", cancel, { once: true });
    if (!draining) void drainServingTurns();
  });
}
