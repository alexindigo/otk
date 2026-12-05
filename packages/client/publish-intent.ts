// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ChoiceAdmission,
  ClientIntent,
  RequestOptions,
} from "./requests.ts";
import { browserStorage, tryStorageOperation } from "./browser-storage.ts";
import { isSessionID, type StorageProbe } from "@otk/protocol";
import type { RequestTracker } from "./requests.ts";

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
  /** Hold saved choices outside the live model until their owner can prove them. */
  restore(
    accept: (slot: string, pair: IntentFlight<HeldIntent<T>>) => boolean,
    ready: () => void,
  ): boolean;
  save(entries: Iterable<readonly [string, IntentFlight<HeldIntent<T>>]>): void;
}

/** A feature supplies its own payload schema; the tracker only receives its admission. */
export function intentWriteThrough<T>(options: {
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  scope: readonly string[];
  clientID: string;
  principal: string | undefined;
  decode(value: unknown): T;
  check?: Pick<RequestTracker, "stageStorage">;
  identify?(value: T): { method: string; sessionID?: string };
}): IntentCustody<T> {
  const storage = options.storage ?? browserStorage();
  const key = JSON.stringify([
    "otk.intent.v1",
    ...options.scope,
    options.clientID,
    options.principal,
  ]);
  type Pair = IntentFlight<HeldIntent<T>>;
  const retained = new Map<string, [string, Pair, boolean?]>();
  let loaded = false;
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
    const saved: [string, Pair, boolean?][] = JSON.parse(
      tryStorageOperation(() => storage?.getItem(key)) ?? "[]",
    );
    return new Map(saved.flatMap(([id, pair, held]) => {
      if (held) {
        retained.set(pair.flight.intent.key, [id, pair, true]);
        return [];
      }
      return [[id, {
        flight: decodeHeld(pair.flight),
        queued: pair.queued && decodeHeld(pair.queued),
      }]];
    }));
  }
  function restore(
    accept: (slot: string, pair: Pair) => boolean,
    ready: () => void,
  ): boolean {
    if (loaded) return retained.size > 0;
    const saved = load();
    loaded = true;
    for (const [slot, pair] of saved) {
      retained.set(pair.flight.intent.key, [slot, pair]);
    }
    for (const [slot, pair] of saved) {
      const key = pair.flight.intent.key;
      stageStoredIntent(
        options.check,
        options.identify,
        pair,
        (result, parked) => {
          if (parked || result && !accept(slot, result)) {
            retained.set(key, [slot, pair, true]);
          } else retained.delete(key);
          ready();
        },
      );
    }
    return saved.size > 0;
  }
  function save(entries: Iterable<readonly [string, Pair]>) {
    const active = [...entries];
    const occupied = new Set(active.map(([id]) => id));
    const selected = [...retained.values()].map(([slot, pair, parked]) =>
      [slot, pair, parked || occupied.has(slot)] as const
    );
    const records = [...active, ...selected].map(([id, pair, parked]) => [id, {
      flight: persistedIntent(pair.flight),
      queued: pair.queued && persistedIntent(pair.queued),
    }, ...(parked ? [true] : [])]);
    if (records.length) {
      const bytes = JSON.stringify(records);
      tryStorageOperation(() => storage?.setItem(key, bytes));
    } else tryStorageOperation(() => storage?.removeItem(key));
  }
  return { load, restore, save };
}

/** Bare absence is not enough to replay a choice with dispatch authority. */
export function stageStoredIntent<T extends HeldIntent<unknown>>(
  check: Pick<RequestTracker, "stageStorage"> | undefined,
  identify:
    | ((value: T["value"]) => { method: string; sessionID?: string })
    | undefined,
  pair: IntentFlight<T>,
  ready: (pair: IntentFlight<T> | undefined, parked?: true) => void,
): void {
  if (!identify || !check?.stageStorage) return ready(pair);
  const { method, sessionID } = identify(pair.flight.value);
  const { clientID, key, origin } = pair.flight.intent;
  const probe: StorageProbe = {
    kind: "intent",
    method,
    intent: {
      clientID,
      key,
      origin,
      window: pair.flight.admission?.window,
    },
  };
  const target: StorageProbe | undefined = isSessionID(sessionID)
    ? { kind: "session", sessionID }
    : undefined;
  if (
    !check.stageStorage(target ? [probe, target] : [probe], (lookup) => {
      const evidence = lookup(probe);
      if (evidence.state === "settled") {
        if (!pair.queued || target && lookup(target).state === "orphan") {
          return ready(undefined, pair.queued ? true : undefined);
        }
        return ready({ flight: pair.queued });
      }
      if (target && lookup(target).state === "orphan") {
        return ready(undefined, true);
      }
      if (
        evidence.state === "current" || evidence.state === "absent" &&
          (!pair.flight.admission || evidence.inputRequired)
      ) {
        return ready(pair);
      }
      ready(undefined, true);
    })
  ) ready(pair);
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
