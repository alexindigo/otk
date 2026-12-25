// SPDX-License-Identifier: LGPL-3.0-only

/** Wait for shared work; an abort ends only this wait, never the work. */
export async function joined<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  function cancel() {
    cancelled.reject(signal.reason);
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([work, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
