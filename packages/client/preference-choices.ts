// SPDX-License-Identifier: LGPL-3.0-only
import {
  DEFAULT_PREFS,
  isPreference,
  type PreferenceKey,
  type Preferences,
  randomID,
  type ServerFrame,
} from "@otk/protocol";
import { durableChoices } from "./publish-intent.ts";
import type { ClientIntent, RequestOptions } from "./requests.ts";
import { createState, type StateFactory } from "./state.ts";

export interface PreferenceChoices {
  readonly state: { prefs: Preferences; ready: boolean };
  receive(frame: ServerFrame): void;
  pending(key: PreferenceKey): boolean;
  set(key: PreferenceKey, value: unknown): void;
  save(key: PreferenceKey, value: unknown): Promise<void>;
}

export function createPreferenceChoices(o: {
  persist(
    key: PreferenceKey,
    value: unknown,
    options: RequestOptions,
  ): Promise<Preferences | void>;
  factory?: StateFactory;
  storage?: Storage | null;
  scope?(principal?: string): string;
  intent?(): ClientIntent;
  failed?(key: string | undefined, cause: unknown): void;
}): PreferenceChoices {
  const initial = { ...DEFAULT_PREFS };
  const clock = (o.factory ?? createState)({
    prefs: initial,
    ready: false,
    revision: 0,
  });
  const standaloneID = o.intent ? undefined : randomID();
  let settled = initial;
  let seen = 0, ready = false;
  const knownKeys = Object.keys(DEFAULT_PREFS) as PreferenceKey[];
  function publish() {
    const prefs = { ...settled };
    for (const key of knownKeys) {
      const requested = choices.requested(key);
      if (requested !== undefined) Object.assign(prefs, { [key]: requested });
    }
    clock.update((state) => {
      state.prefs = prefs;
      state.ready = ready;
      state.revision++;
    });
  }
  const choices = durableChoices<Preferences[PreferenceKey]>({
    storage: o.storage,
    storageKey: o.scope ?? (() => "preference-choices"),
    intent: o.intent ?? (() => ({ clientID: standaloneID!, key: randomID() })),
    publish,
    ready: () => ready || !o.scope,
    restore(key, value) {
      if (!isPreference(key, value)) {
        throw new TypeError("Invalid saved preference");
      }
      return value;
    },
    async run(key, value, options) {
      const before = seen;
      const result = await o.persist(key as PreferenceKey, value, options);
      // Result is durable proof, but an ordered replica seen since dispatch owns
      // newer changes. Adopt only this key, never the full receipt of another key.
      if (result && seen === before) {
        settled = { ...settled, [key]: result[key as PreferenceKey] };
      }
    },
    failed: o.failed ?? (() => {}),
  });
  function choose(
    key: PreferenceKey,
    value: unknown,
    finish?: (cause?: unknown) => void,
  ) {
    if (!isPreference(key, value)) {
      const cause = new TypeError("Invalid preference key or value");
      if (finish) finish(cause);
      else o.failed?.(key, cause);
      return;
    }
    choices.choose(
      key,
      structuredClone(value) as Preferences[PreferenceKey],
      finish,
    );
  }
  return {
    state: clock.state,
    receive(frame) {
      if (frame.t === "welcome" && o.intent) {
        ready = false;
        choices.attach(o.intent().clientID, frame.requests.principal);
        publish();
      } else if (frame.t === "prefs") {
        settled = frame.prefs;
        seen++;
        ready = true;
        publish();
        choices.pump();
      }
    },
    pending(key) {
      void clock.state.revision;
      return choices.requested(key) !== undefined;
    },
    set: (key, value) => choose(key, value),
    save(key, value) {
      return new Promise<void>((resolve, reject) =>
        choose(
          key,
          value,
          (cause) => cause === undefined ? resolve() : reject(cause),
        )
      );
    },
  };
}
