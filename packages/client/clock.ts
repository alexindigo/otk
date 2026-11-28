// SPDX-License-Identifier: LGPL-3.0-only
/** One wall-clock publication per cadence, shared by mounted consumers.
 * This owner knows instants only: it never decides a status or duration. */
const clocks = new Map<
  number,
  { listeners: Set<(now: number) => void>; stop(): void }
>();

/** A one-shot effect with an explicit release for its owner's lifetime. */
export function afterDelay(ms: number, run: () => void): () => void {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}

export function observeTime(
  cadence: number,
  observe: (now: number) => void,
): () => void {
  let clock = clocks.get(cadence);
  if (!clock) {
    const listeners = new Set<(now: number) => void>();
    const timer = setInterval(() => {
      const now = Date.now();
      for (const listener of listeners) listener(now);
    }, cadence);
    clock = { listeners, stop: () => clearInterval(timer) };
    clocks.set(cadence, clock);
  }
  const { listeners, stop } = clock;
  const receive = (now: number) => observe(now);
  listeners.add(receive);
  return () => {
    if (listeners.delete(receive) && !listeners.size) {
      stop();
      clocks.delete(cadence);
    }
  };
}
