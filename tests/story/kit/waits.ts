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

/** Let every queued microtask (and the ones they queue) run. */
export async function drain(turns = DEFAULT_TURNS): Promise<void> {
  for (let turn = 0; turn < turns; turn++) await Promise.resolve();
}

/** Resolve with the predicate's first truthy value. */
export async function until<T>(
  predicate: () => T | false | null | undefined,
  awaited: string,
  options: WaitOptions = {},
): Promise<NonNullable<T>> {
  const turns = options.turns ?? DEFAULT_TURNS;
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
