// SPDX-License-Identifier: LGPL-3.0-only

/** Join owner-scoped work without lending it the waiter's lifetime. */
export async function joined<T>(
  work: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return await work;
  const waiter = signal;
  const cancellation = Promise.withResolvers<never>();
  function abort() {
    cancellation.reject(waiter.reason);
  }
  waiter.addEventListener("abort", abort, { once: true });
  if (waiter.aborted) abort();
  try {
    const result = await Promise.race([work, cancellation.promise]);
    waiter.throwIfAborted();
    return result;
  } finally {
    waiter.removeEventListener("abort", abort);
  }
}
