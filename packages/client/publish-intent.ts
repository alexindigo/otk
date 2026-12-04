// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ChoiceAdmission,
  ClientIntent,
  RequestOptions,
} from "./requests.ts";
import { browserStorage, tryStorageOperation } from "./browser-storage.ts";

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

export interface HeldIntent<T> {
  value: T;
  intent: ClientIntent;
  admission?: ChoiceAdmission;
}

export interface IntentCustody<T> {
  load(): Map<string, IntentFlight<HeldIntent<T>>>;
  save(entries: Iterable<readonly [string, IntentFlight<HeldIntent<T>>]>): void;
}

/** A feature supplies its own payload schema; the tracker only receives its admission. */
export function intentWriteThrough<T>(options: {
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  scope: readonly string[];
  clientID: string;
  principal: string | undefined;
  decode(value: unknown): T;
}): IntentCustody<T> {
  const storage = options.storage ?? browserStorage();
  const key = JSON.stringify([
    "otk.intent.v1",
    ...options.scope,
    options.clientID,
    options.principal,
  ]);
  type Pair = IntentFlight<HeldIntent<T>>;
  function decodeHeld(value: unknown): HeldIntent<T> {
    const entry = value as HeldIntent<unknown>;
    if (
      entry?.intent?.clientID !== options.clientID ||
      typeof entry.intent.key !== "string" ||
      (entry.admission && (typeof entry.admission.window !== "string" ||
        entry.admission.principal !== options.principal))
    ) throw new Error("Invalid saved intent authority");
    return { ...entry, value: options.decode(entry.value) };
  }
  function load(): Map<string, Pair> {
    const saved: [string, Pair][] = JSON.parse(
      tryStorageOperation(() => storage?.getItem(key)) ?? "[]",
    );
    return new Map(saved.map(([id, pair]) => [id, {
      flight: decodeHeld(pair.flight),
      queued: pair.queued && decodeHeld(pair.queued),
    }]));
  }
  function save(entries: Iterable<readonly [string, Pair]>) {
    const records = [...entries].map(([id, pair]) => [id, {
      flight: persistedIntent(pair.flight),
      queued: pair.queued && persistedIntent(pair.queued),
    }]);
    if (records.length) {
      const bytes = JSON.stringify(records);
      tryStorageOperation(() => storage?.setItem(key, bytes));
    } else tryStorageOperation(() => storage?.removeItem(key));
  }
  return { load, save };
}

function persistedIntent<T>({ value, intent, admission }: HeldIntent<T>) {
  return { value, intent, admission };
}

export function admittedIntent<T>(
  held: HeldIntent<T>,
  remember: () => void,
): RequestOptions {
  return {
    intent: held.intent,
    presentation: "feature-owned",
    choice: {
      admission: held.admission,
      dispatched(admission) {
        held.admission = admission;
        remember();
      },
    },
  };
}
