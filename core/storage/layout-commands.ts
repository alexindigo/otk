// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Preferences,
  RpcMethods,
  ShellLayoutCommits,
} from "@otk/protocol";
import type {
  Prefs,
  ReceiptKey,
  RequestRecord,
  Requests,
  StoreWrite,
  WriterRegistry,
} from "@otk/store";
import {
  parseLayoutPatch,
  parseProjectDisclosure,
  parseProjectLocation,
  parseTreeDisclosure,
  writeLayoutPatch,
  writeProjectDisclosure,
  writeProjectLocation,
  writeTreeDisclosure,
} from "../features/layout.ts";
import { layoutCommitProjection } from "../features/layout-commits.ts";
import { preferencesReceipt } from "../features/prefs.ts";
import { completeLocalTransaction } from "../requests/local-completion.ts";
import { object } from "../ws/params.ts";

type DataShape<T> = T extends object ? { [K in keyof T]: DataShape<T[K]> } : T;
type LayoutMethod =
  | "layout.patch"
  | "layout.project"
  | "layout.tree"
  | "layout.location";
type WriteCompletion = { key: Readonly<ReceiptKey>; expectedSeq: number };

export type LayoutCompletionCommands = {
  [K in LayoutMethod]: {
    input: WriteCompletion & { params: DataShape<RpcMethods[K]["params"]> };
    result: {
      record: Readonly<RequestRecord>;
      value: DataShape<Preferences>;
      layoutCommits: DataShape<ShellLayoutCommits>;
    };
  };
};

/** Compose with the worker-local Prefs owner. The caller publishes only on ack. */
export function layoutCompletionRegistry(
  prefs: Prefs<Preferences>,
  requests: Requests,
  now: () => number = Date.now,
): WriterRegistry<LayoutCompletionCommands> {
  const receipt = preferencesReceipt(prefs.options);

  function complete(
    method: LayoutMethod,
    { key, expectedSeq }: WriteCompletion,
    tx: StoreWrite,
    effect: (
      scope: StoreWrite,
      intent: { clientID: string; key: string },
    ) => Preferences,
  ): LayoutCompletionCommands[LayoutMethod]["result"] {
    const completion = completeLocalTransaction(
      tx,
      (scope) =>
        effect(scope, { clientID: key.client_id, key: key.intent_key }),
      receipt.encode,
      receipt.validate,
      (patch, scope) => {
        const record = requests.transition(key, expectedSeq, {
          ...patch,
          updated_at: now(),
        }, scope);
        if (record.method !== method || record.execution !== "local") {
          throw new Error("Receipt does not match layout command");
        }
        return record;
      },
    );
    return { ...completion, layoutCommits: layoutCommitProjection(prefs, tx) };
  }

  return {
    "layout.patch": function completeLayoutPatch(input, tx) {
      return complete("layout.patch", input, tx, (scope, intent) => {
        const { patch, revision, fields } = parseLayoutPatch(
          object(input.params),
        );
        return writeLayoutPatch(prefs, scope, patch, revision, fields, intent);
      });
    },
    "layout.project": function completeProjectDisclosure(input, tx) {
      return complete(
        "layout.project",
        input,
        tx,
        (scope, intent) =>
          writeProjectDisclosure(
            prefs,
            scope,
            parseProjectDisclosure(object(input.params)),
            intent,
          ),
      );
    },
    "layout.tree": function completeTreeDisclosure(input, tx) {
      return complete(
        "layout.tree",
        input,
        tx,
        (scope, intent) =>
          writeTreeDisclosure(
            prefs,
            scope,
            parseTreeDisclosure(object(input.params)),
            intent,
          ),
      );
    },
    "layout.location": function completeProjectLocation(input, tx) {
      return complete(
        "layout.location",
        input,
        tx,
        (scope) =>
          writeProjectLocation(
            prefs,
            scope,
            parseProjectLocation(object(input.params)),
          ),
      );
    },
  };
}
