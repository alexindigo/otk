// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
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
    const saved: [string, Pair, boolean?][] = parseJson(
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

export function admittedIntent(
  held: Pick<HeldIntent<unknown>, "intent" | "admission">,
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

export interface SavedChoice<T> {
  value: T;
  intent: ClientIntent;
  admission?: ChoiceAdmission;
  steps?: Record<string, { intent: ClientIntent; admission?: ChoiceAdmission }>;
}

type Choice<T> = SavedChoice<T> & {
  started?: boolean;
  preparation?: Promise<void>;
  finish?(cause?: unknown): void;
};

/** Keep exact admission beside the payload; the tracker owns transport, not custody. */
export function durableChoices<T, S = T>(o: {
  storage?: Storage | null;
  storageKey(principal: string | undefined): string;
  intent(): ClientIntent;
  publish(): void;
  ready(): boolean;
  encode?(value: T): S;
  restore(key: string, value: S, intent: ClientIntent): T;
  prepare?(value: T, intent: ClientIntent): Promise<void>;
  run(
    key: string,
    value: T,
    options: RequestOptions,
    step: (name: string) => RequestOptions,
  ): Promise<void>;
  retire?(value: T, intent: ClientIntent): void | Promise<void>;
  failed(key: string | undefined, cause: unknown): void;
  check?: Pick<RequestTracker, "stageStorage">;
  identify?(value: T): { method: string; sessionID?: string };
}) {
  const pending = new Map<string, IntentFlight<Choice<T>>>();
  const retained = new Map<
    string,
    [string, IntentFlight<Choice<T>>, boolean?]
  >();
  let scope: string | undefined;
  let attachGeneration = 0;
  let stopped = false;
  function record(choice: Choice<T>): SavedChoice<T | S> {
    const { value, intent, admission, steps } = choice;
    return {
      value: o.encode ? o.encode(value) : value,
      intent,
      admission,
      steps,
    };
  }
  function remember(): boolean {
    const key = scope;
    const storage = o.storage;
    // With no journal configured, no durable reference can prevent retirement.
    if (!key || storage === undefined) return true;
    if (storage === null) return false;
    const entries: [
      string,
      SavedChoice<T | S>,
      SavedChoice<T | S> | undefined,
      boolean?,
    ][] = [
      ...[...pending].map(([key, pair]) =>
        [key, record(pair.flight), pair.queued && record(pair.queued)] as [
          string,
          SavedChoice<T | S>,
          SavedChoice<T | S> | undefined,
        ]
      ),
      ...[...retained.values()].map(([key, pair, parked]) =>
        [
          key,
          record(pair.flight),
          pair.queued && record(pair.queued),
          ...(parked || pending.has(key) ? [true] : []),
        ] as [
          string,
          SavedChoice<T | S>,
          SavedChoice<T | S> | undefined,
          boolean?,
        ]
      ),
    ];
    const bytes = entries.length ? JSON.stringify(entries) : undefined;
    return tryStorageOperation(() => {
      if (bytes === undefined) storage.removeItem(key);
      else storage.setItem(key, bytes);
      return true;
    }) === true;
  }
  function restore(
    key: string,
    choice: SavedChoice<S>,
    clientID: string,
    principal?: string,
  ): Choice<T> {
    if (
      !choice || choice.intent?.clientID !== clientID ||
      typeof choice.intent.key !== "string" ||
      choice.admission && (choice.admission.principal !== principal ||
          typeof choice.admission.window !== "string")
    ) {
      throw new TypeError("Invalid retained setting choice");
    }
    for (const step of Object.values(choice.steps ?? {})) {
      if (
        step.intent?.clientID !== clientID ||
        typeof step.intent.key !== "string" ||
        step.admission &&
          (step.admission.principal !== principal ||
            typeof step.admission.window !== "string")
      ) {
        throw new TypeError("Invalid retained setting step");
      }
    }
    return { ...choice, value: o.restore(key, choice.value, choice.intent) };
  }
  function attach(clientID: string, principal?: string) {
    const next = o.storageKey(principal);
    if (next === scope) return;
    const generation = ++attachGeneration;
    pending.clear();
    retained.clear();
    scope = next;
    try {
      const bytes = tryStorageOperation(() => o.storage?.getItem(next));
      const records = parseJson(bytes ?? "[]") as [
        string,
        SavedChoice<S>,
        SavedChoice<S> | null,
        boolean?,
      ][];
      for (const [key, flight, queued, parked] of records) {
        try {
          if (typeof key !== "string") {
            throw new TypeError("Invalid setting key");
          }
          const pair: IntentFlight<Choice<T>> = {
            flight: restore(key, flight, clientID, principal),
            ...(queued &&
              { queued: restore(key, queued, clientID, principal) }),
          };
          const intentKey = pair.flight.intent.key;
          retained.set(intentKey, [key, pair, parked === true]);
          if (parked === true) continue;
          stageStoredIntent(
            o.check,
            o.identify,
            pair,
            (result, keepParked) => {
              if (stopped || attachGeneration !== generation) return;
              if (keepParked || result && pending.has(key)) {
                retained.set(intentKey, [key, pair, true]);
              } else {
                retained.delete(intentKey);
                if (result) pending.set(key, result);
              }
              saveProgress(key);
              o.publish();
              pump();
            },
          );
        } catch (cause) {
          o.failed(key, cause);
        }
      }
    } catch (cause) {
      o.failed(undefined, cause);
    }
    o.publish();
  }
  function retire(key: string, choice: Choice<T>) {
    void Promise.resolve(choice.preparation).catch(() => {}).then(() =>
      o.retire?.(choice.value, choice.intent)
    ).catch((cause) => o.failed(key, cause));
  }
  function saveProgress(key: string): boolean {
    try {
      return remember();
    } catch (cause) {
      o.failed(key, cause);
      return false;
    }
  }
  function finish(key: string, pair: IntentFlight<Choice<T>>, cause?: unknown) {
    if (!advanceIntent(pending, key, pair, (_id, choice) => choice)) return;
    if (saveProgress(key)) retire(key, pair.flight);
    o.publish();
    pair.flight.finish?.(cause);
    if (cause !== undefined && !pair.queued && !pair.flight.finish) {
      o.failed(key, cause);
    }
    pump();
  }
  async function send(key: string, pair: IntentFlight<Choice<T>>) {
    const { flight } = pair;
    const optionsFor = (
      item: Pick<SavedChoice<T>, "intent" | "admission">,
    ): RequestOptions =>
      admittedIntent(item, () => {
        if (pending.get(key) !== pair) {
          throw new Error("Setting choice was retired before dispatch");
        }
        remember();
      });
    const step = (name: string) => {
      if (pending.get(key) !== pair) {
        throw new Error("Setting choice was retired before dispatch");
      }
      const steps = flight.steps ??= {};
      return optionsFor(steps[name] ??= { intent: o.intent() });
    };
    try {
      if (flight.preparation) await flight.preparation;
      if (pending.get(key) !== pair) return;
      if (!o.ready()) {
        flight.started = false;
        return;
      }
      await o.run(key, flight.value, optionsFor(flight), step);
      finish(key, pair);
    } catch (cause) {
      finish(key, pair, cause);
    }
  }
  function pump() {
    if (!o.ready()) return;
    for (const [key, pair] of pending) {
      if (pair.flight.started) continue;
      pair.flight.started = true;
      queueMicrotask(() => {
        if (pending.get(key) !== pair || !o.ready()) {
          pair.flight.started = false;
          return;
        }
        void send(key, pair);
      });
    }
  }
  function choose(key: string, value: T, finish?: (cause?: unknown) => void) {
    const previous = pending.get(key);
    const saved = previous && { ...previous };
    const choice: Choice<T> = { value, intent: o.intent(), finish };
    let journalUpdated = false;
    try {
      publishIntent(pending, [[key, choice]], {
        admit: (_key, choice) => choice,
        remember: () => {
          journalUpdated = remember();
        },
        publish: o.publish,
        published() {
          if (!o.prepare) return;
          choice.preparation = Promise.resolve().then(() =>
            o.prepare!(value, choice.intent)
          );
          void choice.preparation.catch((cause) => {
            const pair = pending.get(key);
            if (pair?.queued !== choice) return;
            delete pair.queued;
            if (saveProgress(key)) retire(key, choice);
            o.publish();
            if (finish) finish(cause);
            else o.failed(key, cause);
          });
        },
        pump,
      });
      // The old successor was never dispatched; retire only after custody moved.
      if (saved?.queued) {
        if (journalUpdated) retire(key, saved.queued);
        saved.queued.finish?.();
      }
    } catch (cause) {
      if (saved) pending.set(key, saved);
      else pending.delete(key);
      if (finish) finish(cause);
      else o.failed(key, cause);
    }
  }
  return {
    attach,
    choose,
    pump,
    requested(key: string) {
      const pair = pending.get(key);
      return (pair?.queued ?? pair?.flight)?.value;
    },
    stop() {
      stopped = true;
      attachGeneration++;
      pending.clear();
      retained.clear();
    },
  };
}
