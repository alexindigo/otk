// SPDX-License-Identifier: LGPL-3.0-only
import { type FailureValue, failureValue } from "@otk/client";
import { createStore } from "solid-js";
import {
  DEFAULT_PREFS,
  type PreferenceKey,
  type Preferences,
} from "@otk/protocol";
import type { ServerFrame } from "@otk/protocol";
/** Preferences follow the serving core's ordered broadcast, not optimistic writes. */
export interface Toggles {
  state: { prefs: Preferences; ready: boolean; error: FailureValue };
  receive(frame: ServerFrame): void;
  set(key: PreferenceKey, value: Preferences[PreferenceKey]): Promise<void>;
  /** The invoking dialog owns the failure; do not also publish a menu error. */
  save(key: PreferenceKey, value: Preferences[PreferenceKey]): Promise<void>;
}
export function createToggles(
  persist: (
    key: PreferenceKey,
    value: Preferences[PreferenceKey],
  ) => Promise<unknown>,
): Toggles {
  const [state, setState] = createStore<Toggles["state"]>({
    prefs: { ...DEFAULT_PREFS },
    ready: false,
    error: "",
  });
  const save: Toggles["save"] = async (key, value) => {
    // The sidecar's ordered broadcast owns state, including concurrent tabs.
    await persist(key, value);
  };
  return {
    state,
    save,
    receive(frame: ServerFrame): void {
      if (frame.t !== "prefs") return;
      setState((draft) => {
        draft.prefs = frame.prefs;
        draft.ready = true;
        draft.error = "";
      });
    },
    async set(
      key: PreferenceKey,
      value: Preferences[PreferenceKey],
    ): Promise<void> {
      try {
        await save(key, value);
      } catch (error) {
        setState((draft) => {
          draft.error = failureValue(error, { action: "prefs.set" });
        });
      }
    },
  };
}
