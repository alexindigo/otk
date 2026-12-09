// SPDX-License-Identifier: LGPL-3.0-only
import type { WriterData } from "../writer-protocol.ts";
import type { WriterRegistry } from "../writer-runner.ts";
import type { Frecency } from "./frecency.ts";
import type { Prefs } from "./prefs.ts";

/** Detached inputs, never a validator, listener or connection. */
export type PreferenceWriteCommands<P extends object & WriterData> = {
  "prefs.set": {
    input: { key: string; value: WriterData };
    result: P;
  };
  "frecency.bump": {
    input: { directory: string; path: string };
    result: ReturnType<Frecency["bumpWithChanges"]>;
  };
};

export function preferenceWriteRegistry<P extends object & WriterData>(
  prefs: Pick<Prefs<P>, "set">,
  frecency: Frecency,
): WriterRegistry<PreferenceWriteCommands<P>> {
  return {
    "prefs.set": function setPreference({ key, value }, tx) {
      return prefs.set(key, value, tx);
    },
    "frecency.bump": function bumpFrecency({ directory, path }, tx) {
      return frecency.bumpWithChanges(directory, path, tx);
    },
  };
}
