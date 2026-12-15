// SPDX-License-Identifier: LGPL-3.0-only
function waitForReview(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, 8_000);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Recheck live native work when a finish can have been missed by the stream. */
export async function reviewActivity(
  signal: AbortSignal,
  check: () => void | Promise<void>,
  wait: (signal: AbortSignal) => Promise<void> = waitForReview,
): Promise<void> {
  while (!signal.aborted) {
    await wait(signal);
    if (!signal.aborted) await check();
  }
}
