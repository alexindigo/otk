// SPDX-License-Identifier: LGPL-3.0-only
import { sqliteBusyError } from "@otk/store";

export function sqliteBusy(error: unknown): boolean {
  return sqliteBusyError(error);
}

export function sqliteRetryDelayMs(
  attempt: number,
  retryms: number,
  remaining: number,
  random: () => number = Math.random,
): number {
  if (remaining <= 0) return 0;
  const base = Math.max(1, retryms);
  const cap = Math.min(Math.max(base, 500), base * 2 ** Math.min(attempt, 5));
  const sample = Math.min(1, Math.max(0, random()));
  return Math.min(remaining, Math.max(1, Math.ceil(sample * cap)));
}

/** Retry fail-fast lock admission through the caller's cooperative wait port. */
export async function sqliteRetry<T>(
  read: () => T | Promise<T>,
  signal: AbortSignal,
  policy: { busyms: number; retryms: number },
  wait: <U>(readiness: Promise<U>) => Promise<U>,
  random?: () => number,
): Promise<T> {
  let first: number | undefined;
  let attempt = 0;
  for (;;) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      signal.throwIfAborted();
      if (!sqliteBusy(error)) throw error;
      first ??= performance.now();
      const remaining = policy.busyms - (performance.now() - first);
      if (remaining <= 0) throw error;
      await wait(
        new Promise<void>((resolve, reject) => {
          const finish = () => {
            signal.removeEventListener("abort", abort);
            resolve();
          };
          const timer = setTimeout(
            finish,
            sqliteRetryDelayMs(attempt++, policy.retryms, remaining, random),
          );
          const abort = () => {
            clearTimeout(timer);
            reject(signal.reason);
          };
          signal.addEventListener("abort", abort, { once: true });
        }),
      );
    }
  }
}
