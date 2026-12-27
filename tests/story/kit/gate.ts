// SPDX-License-Identifier: LGPL-3.0-only
/** A deferred gate: work that reaches it waits until the test releases,
 * fails or closes it. Every transition is observable, so a story can wait for
 * "the held work started" instead of guessing with time. */

export type GateState = "idle" | "started" | "released" | "failed" | "closed";

/** Rejection delivered to waiters of a closed gate: the work was abandoned. */
export class GateClosed extends Error {
  constructor(label: string) {
    super(`gate "${label}" was closed`);
    this.name = "GateClosed";
  }
}

export class Gate<T = void> {
  #state: GateState = "idle";
  #waiters = 0;
  #outcome = Promise.withResolvers<T>();
  #listeners = new Set<(state: GateState) => void>();

  constructor(readonly label: string) {
    // Waiters attach their own handlers; an unobserved failure is not a leak.
    this.#outcome.promise.catch(() => {});
  }

  get state(): GateState {
    return this.#state;
  }
  /** Some work has reached the gate (it may since have been let through). */
  get started(): boolean {
    return this.#waiters > 0;
  }
  /** The gate no longer holds anything back. */
  get settled(): boolean {
    return this.#state === "released" || this.#state === "failed" ||
      this.#state === "closed";
  }
  /** How many times work reached the gate. */
  get waiters(): number {
    return this.#waiters;
  }

  /** Reach the gate: resolves on release, rejects on fail or close. */
  wait(): Promise<T> {
    this.#waiters++;
    if (this.#state === "idle") this.#move("started");
    return this.#outcome.promise;
  }
  release(value: T): void {
    this.#settle("released", () => this.#outcome.resolve(value));
  }
  fail(error: unknown): void {
    this.#settle("failed", () => this.#outcome.reject(error));
  }
  close(): void {
    this.#settle(
      "closed",
      () => this.#outcome.reject(new GateClosed(this.label)),
    );
  }
  /** Observe each transition; returns the release of the observer. */
  observe(listener: (state: GateState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  describe(): string {
    return `gate "${this.label}" ${this.#state} (${this.#waiters} waiting)`;
  }

  #settle(state: GateState, apply: () => void): void {
    if (this.settled) {
      throw new Error(`${this.describe()} cannot become ${state}`);
    }
    apply();
    this.#move(state);
  }
  #move(state: GateState): void {
    this.#state = state;
    for (const listener of [...this.#listeners]) listener(state);
  }
}
