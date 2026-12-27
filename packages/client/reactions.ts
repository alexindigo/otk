// SPDX-License-Identifier: LGPL-3.0-only
/** Decisions the runtime re-evaluates after its state changes, without a UI
 * framework: every store built through the watched factory notifies one
 * scheduler, which re-reads each reaction once per microtask and applies the
 * ones whose read value changed. */
import type { StateFactory } from "./state.ts";

/** One decision: `read` derives the inputs it acts on, `apply` acts on them.
 * `apply` runs once on the first pass and again whenever `read` returns a
 * value that is not `sameReading` as the last one. */
export interface Reaction<T> {
  read(): T;
  apply(value: T): void;
}

/** Shallow equality of reaction readings: identical values, or arrays and
 * plain objects whose members are identical (`Object.is`). */
export function sameReading(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  }
  if (!plainObject(a) || !plainObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]));
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export interface Reactions {
  /** The same factory, with every store it builds notifying the scheduler. */
  watch(factory: StateFactory): StateFactory;
  /** Register a reaction; its first pass runs on the next scheduled pass. */
  add<T>(reaction: Reaction<T>): void;
  /** A change outside the watched stores (e.g. page presence). */
  notify(): void;
  /** Stop passes and release store subscriptions. */
  dispose(): void;
}

/** Coalesce store notifications into one pass per microtask; reactions run
 * in registration order. A throwing reaction does not stop the others; the
 * first error is rethrown after the pass. */
export function createReactions(
  schedule: (run: () => void) => void = queueMicrotask,
): Reactions {
  const entries: {
    reaction: Reaction<unknown>;
    ran: boolean;
    last?: unknown;
  }[] = [];
  const releases: (() => void)[] = [];
  let pending = false, disposed = false;
  function notify() {
    if (pending || disposed) return;
    pending = true;
    schedule(pass);
  }
  function pass() {
    pending = false;
    if (disposed) return;
    let failure: { cause: unknown } | undefined;
    for (const entry of entries.slice()) {
      if (disposed) return;
      try {
        const value = entry.reaction.read();
        if (entry.ran && sameReading(entry.last, value)) continue;
        entry.ran = true;
        entry.last = value;
        entry.reaction.apply(value);
      } catch (cause) {
        failure ??= { cause };
      }
    }
    if (failure) throw failure.cause;
  }
  return {
    watch(factory) {
      return (initial) => {
        const store = factory(initial);
        if (!disposed) releases.push(store.subscribe(notify));
        return store;
      };
    },
    add(reaction) {
      entries.push({ reaction: reaction as Reaction<unknown>, ran: false });
      notify();
    },
    notify,
    dispose() {
      if (disposed) return;
      disposed = true;
      entries.length = 0;
      for (const release of releases.splice(0)) release();
    },
  };
}
