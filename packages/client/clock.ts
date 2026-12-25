// SPDX-License-Identifier: LGPL-3.0-only
/** One wall-clock publication per cadence, shared by mounted consumers.
 * This owner knows instants only: it never decides a status or duration. */
import { browserEnvironment, type ClientEnvironment } from "./environment.ts";

type Clocks = Map<
  number,
  { listeners: Set<(now: number) => void>; stop(): void }
>;
/** Cadences are shared within one environment (the page), never across. */
const environments = new WeakMap<ClientEnvironment, Clocks>();
function clocksOf(environment: ClientEnvironment): Clocks {
  let clocks = environments.get(environment);
  if (!clocks) environments.set(environment, clocks = new Map());
  return clocks;
}

/** A one-shot effect with an explicit release for its owner's lifetime. */
export function afterDelay(
  ms: number,
  run: () => void,
  environment: ClientEnvironment = browserEnvironment(),
): () => void {
  const timer = environment.setTimeout(run, ms);
  return () => environment.clearTimeout(timer);
}

export function observeTime(
  cadence: number,
  observe: (now: number) => void,
  environment: ClientEnvironment = browserEnvironment(),
): () => void {
  const clocks = clocksOf(environment);
  let clock = clocks.get(cadence);
  if (!clock) {
    const listeners = new Set<(now: number) => void>();
    const timer = environment.setInterval(() => {
      const now = environment.now();
      for (const listener of listeners) listener(now);
    }, cadence);
    clock = { listeners, stop: () => environment.clearInterval(timer) };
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
export function observeLiveSeconds(
  observe: (now: number) => void,
  environment: ClientEnvironment = browserEnvironment(),
): () => void {
  observe(environment.now());
  return observeTime(1000, observe, environment);
}

/** One publication port for several consumers of the same live clock. */
export function createLiveClock(
  publish: (now: number) => void,
  environment: ClientEnvironment = browserEnvironment(),
): {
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
        releaseClock = observeLiveSeconds(publish, environment);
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
