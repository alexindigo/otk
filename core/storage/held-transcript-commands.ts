// SPDX-License-Identifier: LGPL-3.0-only
import type { HeldRepair } from "@otk/harness";
import type {
  DirectoryVerdict,
  HeldTranscripts,
  ReceiptKey,
  RequestRecord,
  Requests,
  SessionDirectoryKey,
  WriterRegistry,
} from "@otk/store";
import { HeldTranscriptWindow } from "../features/held-transcripts.ts";
import { unpackHeldContent, unpackHeldPage } from "../held-transcript-input.ts";
import { completeLocalTransaction } from "../requests/local-completion.ts";
import { metadataReceipt } from "../requests/policies.ts";

declare module "@otk/protocol" {
  interface RequestReceipts {
    "session-missing-acknowledged": boolean;
  }
}

export const missingAcknowledgedReceipt = metadataReceipt(
  "session-missing-acknowledged",
  function parseMissingAcknowledgement(value) {
    if (typeof value !== "boolean") {
      throw new TypeError("Invalid notice acknowledgement receipt");
    }
    return value;
  },
);

type WindowTarget = { session: SessionDirectoryKey };

export type DirectoryCompletionCommands = {
  "sessions.acknowledgeMissing": {
    input: {
      key: Readonly<ReceiptKey>;
      expectedSeq: number;
      session?: SessionDirectoryKey;
      generation: number;
    };
    result: { record: Readonly<RequestRecord>; value: boolean };
  };
};

export type HeldTranscriptCommands = DirectoryCompletionCommands & {
  "heldTranscript.newest": {
    input: WindowTarget & { page: string; generation: number };
    result: undefined;
  };
  "heldTranscript.content": {
    input: WindowTarget & { operation: string; existing: boolean };
    result: undefined;
  };
  "heldTranscript.invalidate": {
    input: WindowTarget & { repair: HeldRepair };
    result: undefined;
  };
  "heldTranscript.lifetime": {
    input: WindowTarget & { deleted: boolean };
    result: DirectoryVerdict;
  };
};

/** Reads, reduction and generation checks run inside the owning transaction. */
export function heldTranscriptRegistry(
  store: HeldTranscripts,
  requests: Requests,
  now: () => number = Date.now,
): WriterRegistry<HeldTranscriptCommands> {
  const window = new HeldTranscriptWindow(store);
  return {
    "heldTranscript.newest": function retainNewestPage(input, tx) {
      window.newest(
        input.session,
        unpackHeldPage(input.page),
        input.generation,
        tx,
      );
      return undefined;
    },
    "heldTranscript.content": function retainNativeContent(input, tx) {
      window.content(
        input.session,
        unpackHeldContent(input.operation),
        input.existing,
        tx,
      );
      return undefined;
    },
    "heldTranscript.invalidate": function invalidateRetainedWindow(input, tx) {
      window.invalidate(input.session, input.repair, tx);
      return undefined;
    },
    "heldTranscript.lifetime": function storeHeldLifetime(
      { session, deleted },
      tx,
    ) {
      if (deleted) store.purge(session, tx);
      else store.directory.accept(session, false, tx);
      return store.directory.verdict(session);
    },
    "sessions.acknowledgeMissing": function acknowledgeMissingVerdict(
      input,
      tx,
    ) {
      return completeLocalTransaction(
        tx,
        (scope) =>
          !!input.session &&
          store.directory.acknowledge(input.session, input.generation, scope),
        missingAcknowledgedReceipt.encode,
        missingAcknowledgedReceipt.validate,
        (patch, scope) => {
          const record = requests.transition(input.key, input.expectedSeq, {
            ...patch,
            updated_at: now(),
          }, scope);
          if (
            record.method !== "sessions.acknowledgeMissing" ||
            record.execution !== "local"
          ) {
            throw new Error("Receipt does not match directory acknowledgement");
          }
          return record;
        },
      );
    },
  };
}
