// SPDX-License-Identifier: LGPL-3.0-only
import { DEFAULT_PREFS, isPreference, type Preferences } from "@otk/protocol";
import { HarnessError } from "@otk/harness";
import type { Prefs, PrefsOptions } from "@otk/store";
import type { Harness } from "@otk/harness";
import type { RpcRegistry } from "../ws/registry.ts";
import {
  localExecution,
  localWrite,
  type MetadataReceipt,
  metadataReceipt,
  readExecution,
} from "../requests/policies.ts";
import { object } from "../ws/params.ts";
import { acknowledgedPreferenceValue } from "../storage/preference-acks.ts";
import type { PreferenceCompletionCommands } from "../storage/preference-commands.ts";
import { markWholeLayoutCommit } from "./layout-commits.ts";

export const preferencesReceipt = (
  options: PrefsOptions<Preferences>,
): MetadataReceipt<Preferences> =>
  metadataReceipt("preferences", (value) => {
    const snapshot = object(value);
    const result: Partial<Preferences> = {};
    for (const key of Object.keys(options.defaults)) {
      if (!options.validate(key, snapshot[key])) {
        throw new TypeError("Invalid preferences receipt");
      }
      Object.assign(result, { [key]: structuredClone(snapshot[key]) });
    }
    return result as Preferences;
  });

export const prefsOptions: PrefsOptions<Preferences> = {
  defaults: DEFAULT_PREFS,
  validate: isPreference,
  invalid: () => new HarnessError("params", "Invalid preference key or value"),
};

export function register(
  rpc: RpcRegistry,
  _harness: Harness,
  prefs: Prefs<Preferences>,
): void {
  const receipt = preferencesReceipt(prefs.options);
  rpc.register("prefs.get", {
    execution: readExecution(() => ({ resource: "preferences" })),
    params: () => undefined,
    handler: () => prefs.get(),
  });
  rpc.register("prefs.set", {
    execution: {
      ...localExecution(() => ({ resource: "preferences" }), receipt),
      durable: "prefs.completeSet",
    },
    params: (p) => {
      if (!prefs.options.validate(p.key, p.value)) {
        throw prefs.options.invalid();
      }
      return { key: p.key, value: p.value };
    },
    handler: (ctx, p) =>
      ctx.execution?.localCommand
        ? acknowledgedPreferenceValue(
          ctx.execution.localCommand({
            name: "prefs.completeSet",
            input: {
              keyName: p.key,
              value: p
                .value as PreferenceCompletionCommands["prefs.completeSet"][
                  "input"
                ]["value"],
            },
          }),
          prefs.options.invalid,
        )
        : localWrite(
          ctx,
          (tx) => {
            if (p.key === "shellLayout") {
              markWholeLayoutCommit(
                prefs,
                tx,
                p.value as Preferences["shellLayout"],
                ctx.execution?.key,
              );
            }
            return prefs.set(p.key, p.value, tx);
          },
          receipt,
        ),
  });
}
