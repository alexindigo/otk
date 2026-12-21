// SPDX-License-Identifier: LGPL-3.0-only
import { createPreferenceChoices, type PreferenceChoices } from "@otk/client";
import type { PreferenceKey, Preferences } from "@otk/protocol";
import { solidState } from "../state/binding.ts";

export type Toggles = PreferenceChoices;
export function createToggles(
  persist: (
    key: PreferenceKey,
    value: Preferences[PreferenceKey],
  ) => Promise<unknown>,
): Omit<Toggles, "set"> & { set: Toggles["save"] } {
  const owner = createPreferenceChoices({
    factory: solidState,
    async persist(key, value) {
      await persist(key, value as Preferences[PreferenceKey]);
    },
  });
  return { ...owner, set: owner.save };
}
