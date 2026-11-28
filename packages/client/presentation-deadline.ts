// SPDX-License-Identifier: LGPL-3.0-only

interface DeadlineClock {
  now(): number;
  schedule(run: () => void, delay: number): () => void;
}

const clock: DeadlineClock = {
  now: Date.now,
  schedule(run, delay) {
    const id = setTimeout(run, delay);
    return () => clearTimeout(id);
  },
};

/** A one-shot publication. A superseded callback cannot publish for its successor. */
export function createPresentationDeadline(time: DeadlineClock = clock): {
  readonly active: boolean;
  cancel(): void;
  arm(delay: number, fire: () => void): void;
} {
  let release: (() => void) | undefined;
  let generation = 0;
  const cancel = () => {
    ++generation;
    release?.();
    release = undefined;
  };
  return {
    get active() {
      return release !== undefined;
    },
    cancel,
    arm(delay: number, fire: () => void) {
      cancel();
      const owner = generation, at = time.now() + delay;
      const tick = () => {
        if (owner !== generation) return;
        const remaining = at - time.now();
        if (remaining > 0) release = time.schedule(tick, remaining);
        else {
          cancel();
          fire();
        }
      };
      release = time.schedule(tick, delay);
    },
  };
}
