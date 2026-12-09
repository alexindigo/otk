// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Preferences,
  ShellLayoutCommits,
  ShellLayoutField,
} from "@otk/protocol";
import type {
  Frecency,
  Prefs,
  ReceiptKey,
  RequestRecord,
  Requests,
  StoreWrite,
  WriterRegistry,
} from "@otk/store";
import {
  layoutCommitProjection,
  markWholeLayoutCommit,
} from "../features/layout-commits.ts";
import { preferencesReceipt } from "../features/prefs.ts";
import { completeLocalTransaction } from "../requests/local-completion.ts";
import { type MetadataReceipt, metadataReceipt } from "../requests/policies.ts";

// Convert the open preference interfaces to structural data at the boundary.
type DataShape<T> = T extends object ? { [K in keyof T]: DataShape<T[K]> } : T;
type PreferenceSnapshot = DataShape<Preferences>;
type WriteCompletion = { key: Readonly<ReceiptKey>; expectedSeq: number };
type Bump = ReturnType<Frecency["bumpWithChanges"]>;

export type PreferenceCompletionCommands = {
  "prefs.completeSet": {
    input: WriteCompletion & {
      keyName: string;
      value: PreferenceSnapshot[keyof Preferences];
    };
    result: {
      record: Readonly<RequestRecord>;
      value: PreferenceSnapshot;
      layoutFields: ShellLayoutField[];
      layoutCommits: DataShape<ShellLayoutCommits>;
    };
  };
  "frecency.completeBump": {
    // The caller resolves the authoritative session directory before submitting.
    input: WriteCompletion & { directory: string; path: string };
    result: { record: Readonly<RequestRecord>; value: Bump };
  };
};

/** Keep the prepared-local policy's durable timestamp, not a path or patch. */
const frecencyReceipt = metadataReceipt(
  "frecency-bumped",
  function parseBump(value) {
    if (
      !value || typeof value !== "object" || !("time" in value) ||
      !Number.isSafeInteger(value.time) || Number(value.time) < 0
    ) throw new TypeError("Invalid frecency receipt");
    return { time: Number(value.time) };
  },
);

export function preferenceCompletionRegistry(
  prefs: Prefs<Preferences>,
  frecency: Frecency,
  requests: Requests,
  now: () => number = Date.now,
): WriterRegistry<PreferenceCompletionCommands> {
  const prefsReceipt = preferencesReceipt(prefs.options);

  function complete<T, R>(
    method: "prefs.set" | "frecency.bump",
    { key, expectedSeq }: WriteCompletion,
    tx: StoreWrite,
    effect: (scope: StoreWrite) => T,
    receipt: MetadataReceipt<R>,
    project: (value: T) => R,
  ) {
    return completeLocalTransaction(
      tx,
      effect,
      (value) => receipt.encode(project(value)),
      receipt.validate,
      (patch, scope) => {
        const record = requests.transition(key, expectedSeq, {
          ...patch,
          updated_at: now(),
        }, scope);
        if (record.method !== method || record.execution !== "local") {
          throw new Error("Receipt does not match preference command");
        }
        return record;
      },
    );
  }

  return {
    "prefs.completeSet": function completePreference(input, tx) {
      const { keyName, value } = input;
      const result = complete(
        "prefs.set",
        input,
        tx,
        function setPreference(scope) {
          if (!prefs.options.validate(keyName, value)) {
            throw prefs.options.invalid();
          }
          const intent = {
            clientID: input.key.client_id,
            key: input.key.intent_key,
          };
          const layoutFields = keyName === "shellLayout"
            ? markWholeLayoutCommit(
              prefs,
              scope,
              value as Preferences["shellLayout"],
              intent,
            )
            : [];
          return { prefs: prefs.set(keyName, value, scope), layoutFields };
        },
        prefsReceipt,
        ({ prefs }) => prefs,
      );
      const layoutCommits = layoutCommitProjection(prefs, tx);
      return {
        record: result.record,
        value: result.value.prefs,
        layoutCommits,
        layoutFields: result.value.layoutFields,
      };
    },
    "frecency.completeBump": function completeFrecency(input, tx) {
      return complete(
        "frecency.bump",
        input,
        tx,
        function bumpFrecency(scope) {
          return frecency.bumpWithChanges(input.directory, input.path, scope);
        },
        frecencyReceipt,
        ({ time }) => ({ time }),
      );
    },
  };
}
