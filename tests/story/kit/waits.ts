// SPDX-License-Identifier: LGPL-3.0-only
/** Waits that never sleep. They drain the microtask queue and move the manual
 * environment's clock only when the caller says so, then fail with what was
 * awaited and the last state they saw. */
import type { ManualEnvironment } from "../../support/manual-environment.ts";

/** Microtask turns one wait round may drain before it gives up. */
export const DEFAULT_TURNS = 500;

export class WaitFailure extends Error {
  constructor(
    readonly awaited: string,
    readonly observed: unknown,
    detail: string,
  ) {
    super(
      `waited for ${awaited}: ${detail}; last observed: ${show(observed)}`,
    );
    this.name = "WaitFailure";
  }
}

export interface WaitOptions {
  /** Report this as the last observed state when the wait fails. */
  observe?: () => unknown;
  /** Advance this environment by `stepMs` per round, up to `maxMs` in total,
   * only after the microtasks of a round are drained without success. */
  advance?: { environment: ManualEnvironment; stepMs: number; maxMs: number };
  /** Microtask turns per round. */
  turns?: number;
  /** A reason to stop waiting at once (for example a host violation). */
  abort?: () => string | undefined;
}

/** Refuse a budget that would never run out or never be spent. */
function checkBudget(name: string, value: number, positive = false): void {
  if (Number.isFinite(value) && (positive ? value > 0 : value >= 0)) return;
  throw new RangeError(
    `${name} must be finite and ${
      positive ? "positive" : "not negative"
    }, got ${value}`,
  );
}

/** Let every queued microtask (and the ones they queue) run. */
export async function drain(turns = DEFAULT_TURNS): Promise<void> {
  checkBudget("turns", turns);
  for (let turn = 0; turn < turns; turn++) await Promise.resolve();
}

/** Resolve with the predicate's first truthy value. */
export async function until<T>(
  predicate: () => T | false | null | undefined,
  awaited: string,
  options: WaitOptions = {},
): Promise<NonNullable<T>> {
  const turns = options.turns ?? DEFAULT_TURNS;
  checkBudget("turns", turns);
  if (options.advance) {
    checkBudget("advance.stepMs", options.advance.stepMs, true);
    checkBudget("advance.maxMs", options.advance.maxMs);
  }
  const observe = options.observe ?? (() => undefined);
  let advanced = 0;
  for (;;) {
    for (let turn = 0; turn <= turns; turn++) {
      const aborted = options.abort?.();
      if (aborted) throw new WaitFailure(awaited, observe(), aborted);
      const value = predicate();
      if (value) return value as NonNullable<T>;
      if (turn < turns) await Promise.resolve();
    }
    const advance = options.advance;
    if (!advance || advanced + advance.stepMs > advance.maxMs) {
      throw new WaitFailure(
        awaited,
        observe(),
        `not reached after ${turns} microtask turns per round and ${advanced} ms advanced`,
      );
    }
    advance.environment.advance(advance.stepMs);
    advanced += advance.stepMs;
  }
}

/** The outcome of work that must end without anything else happening. A plain
 * `await` would hang the story when it does not. */
export async function outcome<T>(
  work: Promise<T>,
  awaited: string,
  options: WaitOptions = {},
): Promise<T> {
  let settled = false;
  const done = () => void (settled = true);
  work.then(done, done);
  await until(() => settled, awaited, options);
  return await work;
}

/** How long `eventually` lets real I/O go without the awaited state. It bounds
 * a broken story; it is not a speed check. */
export const FAILURE_BOUND_MS = 30_000;

/** For stories over real storage: re-read whenever an owner reports a change,
 * and resolve with the first truthy value. Nothing is polled. */
export function eventually<T>(
  subscribe: (changed: () => void) => () => void,
  read: () => T | false | null | undefined,
  awaited: string,
  options: { observe?: () => unknown; boundMs?: number } = {},
): Promise<NonNullable<T>> {
  const boundMs = options.boundMs ?? FAILURE_BOUND_MS;
  return new Promise((resolve, reject) => {
    let release = () => {};
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(bound);
      try {
        release();
        finish();
      } catch (cause) {
        reject(cause);
      }
    };
    const check = () => {
      if (settled) return;
      try {
        const value = read();
        if (value) settle(() => resolve(value as NonNullable<T>));
      } catch (cause) {
        settle(() => reject(cause));
      }
    };
    const bound = setTimeout(
      () =>
        settle(() =>
          reject(
            new WaitFailure(
              awaited,
              options.observe?.(),
              "no reported change reached it",
            ),
          )
        ),
      boundMs,
    );
    release = subscribe(check);
    if (settled) release();
    else check();
  });
}

/** A compact, cycle-safe rendering of observed state for failure messages. */
export function show(value: unknown): string {
  if (value === undefined) return "(nothing observed)";
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, item) => {
      if (item && typeof item === "object") {
        if (seen.has(item)) return "[cycle]";
        seen.add(item);
      }
      return item;
    }) ?? String(value);
  } catch {
    return String(value);
  }
}
