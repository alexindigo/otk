// SPDX-License-Identifier: LGPL-3.0-only

/** Per owner/key: keep the admitted flight and only the latest successor. */
export interface IntentFlight<T> {
  flight: T;
  queued?: T;
}

/** Reserve the whole interaction before publishing or starting any effects. */
export function publishIntent<K, T>(
  pending: Map<K, IntentFlight<T>>,
  choices: readonly (readonly [K, T])[],
  hooks: {
    admit(key: K, choice: T): T;
    supersede?(choice: T): void;
    remember(): void;
    publish(): void;
    published?(): void;
    pump(): void;
  },
): void {
  for (const [key, choice] of choices) {
    const pair = pending.get(key);
    if (pair) {
      if (pair.queued !== undefined) hooks.supersede?.(pair.queued);
      pair.queued = choice;
    } else pending.set(key, { flight: hooks.admit(key, choice) });
  }
  if (!choices.length) return;
  hooks.remember();
  hooks.publish();
  hooks.published?.();
  hooks.pump();
}

/** A stale completion cannot retire the replacement flight. */
export function advanceIntent<K, T>(
  pending: Map<K, IntentFlight<T>>,
  key: K,
  pair: IntentFlight<T>,
  admit: (key: K, choice: T) => T,
): boolean {
  if (pending.get(key) !== pair) return false;
  if (pair.queued === undefined) pending.delete(key);
  else pending.set(key, { flight: admit(key, pair.queued) });
  return true;
}
