// SPDX-License-Identifier: LGPL-3.0-only

type Timer = ReturnType<typeof setTimeout> | number;

export type Scheduler = {
  now(): number;
  setTimeout(callback: () => void, delay: number): Timer;
  clearTimeout(timer: Timer): void;
};

export type TimingOptions = {
  inactivityms?: number;
  cancelms?: number;
  settlems?: number;
  quietms?: number;
  scheduler?: Scheduler;
};

const realScheduler: Scheduler = {
  now: () => Date.now(),
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (timer) => clearTimeout(timer),
};
const slice = 30_000;
const lateTolerance = 1_000;

/** Counts active time and treats an overdue wake after suspension as activity. */
export class Deadline {
  #timer?: Timer;
  #remaining?: number;
  #paused = false;
  #armedAt = 0;
  #period: number;

  constructor(
    duration: number,
    private readonly expired: () => void,
    private readonly scheduler: Scheduler = realScheduler,
  ) {
    this.#period = duration;
  }

  reset(duration = this.#period) {
    this.#cancelTimer();
    this.#remaining = this.#period = duration;
    this.#arm();
  }

  pause() {
    if (this.#paused) return;
    this.#paused = true;
    if (this.#timer !== undefined && this.#remaining !== undefined) {
      const elapsed = Math.max(0, this.scheduler.now() - this.#armedAt);
      this.#remaining = Math.max(0, this.#remaining - elapsed);
    }
    this.#cancelTimer();
  }

  resume() {
    if (!this.#paused) return;
    this.#paused = false;
    this.#arm();
  }

  clear() {
    this.#cancelTimer();
    this.#remaining = undefined;
    this.#paused = false;
  }

  #cancelTimer() {
    if (this.#timer !== undefined) this.scheduler.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #arm() {
    if (this.#paused || this.#remaining === undefined) return;
    const wait = Math.min(slice, this.#remaining);
    this.#armedAt = this.scheduler.now();
    this.#timer = this.scheduler.setTimeout(() => this.#tick(wait), wait);
  }

  #tick(wait: number) {
    this.#timer = undefined;
    const elapsed = Math.max(0, this.scheduler.now() - this.#armedAt);
    if (elapsed > wait + lateTolerance) {
      this.reset();
      return;
    }
    this.#remaining = (this.#remaining ?? 0) - elapsed;
    if (this.#remaining > 0) this.#arm();
    else {
      this.#remaining = undefined;
      this.expired();
    }
  }
}
