// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type { LegacyBranchReceipt, SavedBranchSummary } from "@otk/protocol";
import type {
  BranchScope,
  ReceiptKey,
  RequestRecord,
  Requests,
  SavedBranches,
  StoreWrite,
  WriterRegistry,
} from "@otk/store";
import { completeLocalTransaction } from "../requests/local-completion.ts";
import type { MetadataReceipt } from "../requests/policies.ts";
import { inboxWriterRejection } from "./inbox-acks.ts";

const INVALID = "Invalid saved branch parameters";
export function invalidSavedBranch() {
  return new HarnessError("params", INVALID);
}

/** Preserve the public params failure across the writer's error DTO. */
export async function acknowledgedBranchValue<T extends { value: unknown }>(
  completion: Promise<T>,
): Promise<T["value"]> {
  try {
    return (await completion).value;
  } catch (error) {
    if (inboxWriterRejection(error) === INVALID) throw invalidSavedBranch();
    throw error;
  }
}

type Owned<T = unknown> = { owner: BranchScope } & T;
type Ref = Owned<{ id: string }>;
type Legacy = Owned<{ legacyKey: string; digest: string }>;
type Begin = Owned<{ branch: Parameters<SavedBranches["begin"]>[1] }>;
type Append = Ref & {
  ordinal: number;
  offset: number;
  payload: Uint8Array;
  last: boolean;
};
type Capture = Ref & { count: number; drafts: number };
type Fence = { key: Readonly<ReceiptKey>; expectedSeq: number };
type Completion<I, R> = {
  input: Fence & I;
  result: { record: Readonly<RequestRecord>; value: R };
};

export type SavedBranchCompletionCommands = {
  "savedBranches.begin": Completion<Begin, null>;
  "savedBranches.draftChunk": Completion<Append & { edit?: string }, null>;
  "savedBranches.capture": Completion<Capture, SavedBranchSummary>;
  "savedBranches.settle": Completion<Ref & { committedAt?: number }, null>;
  "savedBranches.delete": Completion<Ref, null>;
  "savedBranches.cancel": Completion<Ref, null>;
  "savedBranches.importBegin": Completion<Legacy & Begin, LegacyBranchReceipt>;
  "savedBranches.importChunk": Completion<
    Legacy & Pick<Append, "offset" | "payload" | "last">,
    null
  >;
  "savedBranches.importFinish": Completion<
    Legacy & { validated?: string },
    LegacyBranchReceipt
  >;
};

export type SavedBranchStandaloneCommands = {
  "savedBranches.stagePrompt": { input: Begin; result: null };
  "savedBranches.appendCapture": {
    input: Append & { type: string };
    result: null;
  };
  "savedBranches.finishPrompt": { input: Capture; result: SavedBranchSummary };
  "savedBranches.retireCapture": { input: Ref; result: boolean };
  "savedBranches.reclaim": { input: Ref; result: boolean };
};

export type SavedBranchWriteCommands =
  & SavedBranchCompletionCommands
  & SavedBranchStandaloneCommands;

/** Both fixtures and the worker use the same transaction-local decisions. */
export function savedBranchEffects(store: SavedBranches) {
  return {
    begin({ owner, branch }: Begin, tx?: StoreWrite) {
      store.begin(owner, branch, tx);
      return null;
    },
    append(
      { owner, id, ordinal, type, offset, payload, last, edit }: Append & {
        type: string;
        edit?: string;
      },
      tx?: StoreWrite,
    ) {
      store.append(owner, id, ordinal, type, offset, payload, last, tx, edit);
      return null;
    },
    finish({ owner, id, count, drafts }: Capture, tx?: StoreWrite) {
      return store.finishCapture(owner, id, count, drafts, tx);
    },
    settle(
      { owner, id, committedAt }: Ref & { committedAt?: number },
      tx: StoreWrite,
    ) {
      store.settle(owner, id, committedAt, tx);
      return null;
    },
    retire({ owner, id }: Ref, published: boolean, tx?: StoreWrite) {
      return store.retire(owner, id, published, tx);
    },
    reclaim({ owner, id }: Ref, tx?: StoreWrite) {
      return store.reclaim(owner, id, tx);
    },
    importBegin(
      { owner, legacyKey, digest, branch }: Legacy & Begin,
      tx: StoreWrite,
    ): LegacyBranchReceipt {
      const existing = store.legacy(owner, legacyKey, digest);
      if (existing) return existing;
      store.begin(owner, {
        ...branch,
        witness: "legacy",
        legacy: { key: legacyKey, digest },
      }, tx);
      return { id: branch.id, state: "staging" };
    },
    importChunk(
      { owner, legacyKey, digest, offset, payload, last }:
        & Legacy
        & Pick<Append, "offset" | "payload" | "last">,
      tx: StoreWrite,
    ) {
      const receipt = store.legacy(owner, legacyKey, digest);
      if (!receipt) throw invalidSavedBranch();
      if (
        receipt.state === "staging" &&
        !store.sameChunk(owner, receipt.id, 0, offset, payload)
      ) {
        store.append(owner, receipt.id, 0, "legacy", offset, payload, last, tx);
      }
      return null;
    },
    importFinish(
      { owner, legacyKey, digest, validated }: Legacy & { validated?: string },
      tx: StoreWrite,
    ): LegacyBranchReceipt {
      const current = store.legacy(owner, legacyKey, digest);
      if (!current) throw invalidSavedBranch();
      if (current.state !== "staging") return current;
      if (current.id !== validated) throw invalidSavedBranch();
      store.finalize(owner, current.id, 1, tx);
      return { id: current.id, state: "published" };
    },
  };
}

export function savedBranchWriteRegistry(
  store: SavedBranches,
  requests: Requests,
  receipts: {
    written: MetadataReceipt<null>;
    summary: MetadataReceipt<SavedBranchSummary>;
    imported: MetadataReceipt<LegacyBranchReceipt>;
  },
  now: () => number = Date.now,
): WriterRegistry<SavedBranchWriteCommands> {
  const effects = savedBranchEffects(store);
  function complete<T>(
    method: keyof SavedBranchCompletionCommands,
    { key, expectedSeq, owner }: Fence & Owned,
    tx: StoreWrite,
    effect: (tx: StoreWrite) => T,
    receipt: MetadataReceipt<T>,
  ) {
    if (owner.principal !== key.principal) throw invalidSavedBranch();
    return completeLocalTransaction(
      tx,
      effect,
      receipt.encode,
      receipt.validate,
      (patch, scope) => {
        const record = requests.transition(key, expectedSeq, {
          ...patch,
          updated_at: now(),
        }, scope);
        if (record.method !== method || record.execution !== "local") {
          throw new Error("Receipt does not match saved branch command");
        }
        return record;
      },
    );
  }
  return {
    "savedBranches.begin": (input, tx) =>
      complete(
        "savedBranches.begin",
        input,
        tx,
        (scope) => effects.begin(input, scope),
        receipts.written,
      ),
    "savedBranches.draftChunk": (input, tx) =>
      complete(
        "savedBranches.draftChunk",
        input,
        tx,
        (scope) => effects.append({ ...input, type: "draft" }, scope),
        receipts.written,
      ),
    "savedBranches.capture": (input, tx) =>
      complete(
        "savedBranches.capture",
        input,
        tx,
        (scope) => effects.finish(input, scope),
        receipts.summary,
      ),
    "savedBranches.settle": (input, tx) =>
      complete(
        "savedBranches.settle",
        input,
        tx,
        (scope) => effects.settle(input, scope),
        receipts.written,
      ),
    "savedBranches.delete": (input, tx) =>
      complete("savedBranches.delete", input, tx, (scope) => {
        effects.retire(input, true, scope);
        return null;
      }, receipts.written),
    "savedBranches.cancel": (input, tx) =>
      complete("savedBranches.cancel", input, tx, (scope) => {
        effects.retire(input, false, scope);
        return null;
      }, receipts.written),
    "savedBranches.importBegin": (input, tx) =>
      complete(
        "savedBranches.importBegin",
        input,
        tx,
        (scope) => effects.importBegin(input, scope),
        receipts.imported,
      ),
    "savedBranches.importChunk": (input, tx) =>
      complete(
        "savedBranches.importChunk",
        input,
        tx,
        (scope) => effects.importChunk(input, scope),
        receipts.written,
      ),
    "savedBranches.importFinish": (input, tx) =>
      complete(
        "savedBranches.importFinish",
        input,
        tx,
        (scope) => effects.importFinish(input, scope),
        receipts.imported,
      ),
    "savedBranches.stagePrompt": effects.begin,
    "savedBranches.appendCapture": effects.append,
    "savedBranches.finishPrompt": effects.finish,
    "savedBranches.retireCapture": (input, tx) =>
      effects.retire(input, false, tx),
    "savedBranches.reclaim": effects.reclaim,
  };
}
