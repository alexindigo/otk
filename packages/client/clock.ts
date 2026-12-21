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

/** Live retry and work displays borrow the same second ticks. Each reader
 * samples on admission and releases the shared interval when it goes idle. */
export function observeLiveSeconds(observe: (now: number) => void): () => void {
  observe(Date.now());
  return observeTime(1000, observe);
}

/** One publication port for several consumers of the same live clock. */
export function createLiveClock(publish: (now: number) => void): {
  retain(): () => void;
  stop(): void;
} {
  let releaseClock: (() => void) | undefined;
  let readers = 0;
  let stopped = false;
  const clear = () => {
    releaseClock?.();
    releaseClock = undefined;
  };
  return {
    retain() {
      if (stopped) return () => {};
      if (++readers === 1) {
        releaseClock = observeLiveSeconds(publish);
      }
      let retained = true;
      return () => {
        if (!retained) return;
        retained = false;
        if (--readers === 0) clear();
      };
    },
    stop() {
      stopped = true;
      clear();
    },
  };
}
