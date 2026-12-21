// SPDX-License-Identifier: LGPL-3.0-only
export type WatchdogTimers = {
  set(run: () => void, ms: number): unknown;
  clear(timer: unknown): void;
};

const systemTimers: WatchdogTimers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export class Watchdog {
  #timer: unknown;
  constructor(
    readonly milliseconds: number,
    readonly expired: () => void,
    private readonly timers: WatchdogTimers = systemTimers,
  ) {}
  touch(): void {
    this.stop();
    this.#timer = this.timers.set(this.expired, this.milliseconds);
  }
  stop(): void {
    if (this.#timer !== undefined) this.timers.clear(this.#timer);
    this.#timer = undefined;
  }
}
export class Backoff {
  #seconds = 1;
  constructor(readonly maximum: number) {}
  connected(): void {
    this.#seconds = 1;
  }
  next(): number {
    const delay = this.#seconds;
    this.#seconds = Math.min(this.maximum, this.#seconds * 2);
    return delay * 1000;
  }
}
