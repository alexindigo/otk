// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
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
  readonly state: {
    prefs: Preferences;
    ready: boolean;
    /** Controls may remain visible while the same principal awaits write admission. */
    controlsReady: boolean;
  };
  receive(frame: ServerFrame): void;
  pending(key: PreferenceKey): boolean;
  set(key: PreferenceKey, value: unknown): void;
  save(key: PreferenceKey, value: unknown): Promise<void>;
}

function capturePreference(key: PreferenceKey, value: unknown) {
  if (!isPreference(key, value)) {
    throw new TypeError("Invalid preference key or value");
  }
  // The journal and RPC use JSON. Capture that data once, without retaining
  // a view's store proxies or publishing a value different from the write.
  const captured: unknown = parseJson(JSON.stringify(value));
  if (!isPreference(key, captured)) {
    throw new TypeError("Invalid captured preference value");
  }
  return captured as Preferences[PreferenceKey];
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
    controlsReady: false,
    revision: 0,
  });
  const standaloneID = o.intent ? undefined : randomID();
  let settled = initial;
  let seen = 0, ready = false;
  let controlsReady = false;
  let principal: string | undefined;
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
      state.controlsReady = controlsReady;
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
    let captured: Preferences[PreferenceKey];
    try {
      captured = capturePreference(key, value);
    } catch (cause) {
      // Only capture is guarded here; durableChoices owns admission and any
      // rollback. An undefined throw is not a successful save.
      const error = cause === undefined
        ? new TypeError("Could not capture preference")
        : cause;
      if (finish) finish(error);
      else o.failed?.(key, error);
      return;
    }
    choices.choose(key, captured, finish);
  }
  return {
    state: clock.state,
    receive(frame) {
      if (frame.t === "welcome" && o.intent) {
        const nextPrincipal = frame.requests.principal;
        if (nextPrincipal !== principal) controlsReady = false;
        principal = nextPrincipal;
        ready = false;
        choices.attach(o.intent().clientID, principal);
        publish();
      } else if (frame.t === "prefs") {
        settled = frame.prefs;
        seen++;
        ready = true;
        controlsReady = true;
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
