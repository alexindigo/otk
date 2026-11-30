// SPDX-License-Identifier: LGPL-3.0-only

/** A subscribed native stream can miss a finish without disconnecting.
 * Recheck only while the adapter has live work to validate. The timer is not
 * a lease: elapsed time alone can never retire work. */
export async function reviewActivity(
  signal: AbortSignal,
  check: () => void | Promise<void>,
): Promise<void> {
  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, 8_000);
      signal.addEventListener("abort", done, { once: true });
    });
    if (!signal.aborted) await check();
  }
}
