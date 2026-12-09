// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExecutionScope,
  ExecutionSetting,
  ProgramAssign,
  ProjectMoveTarget,
} from "@otk/protocol";
import type {
  ContainerPathOverride,
  ContainerPathTarget,
  ProjectOrderStore,
  ReceiptKey,
  RequestRecord,
  Requests,
  StoreWrite,
} from "@otk/store";
import type { ProgramChangeFacts } from "../features/programs.ts";
import { completeLocalTransaction } from "../requests/local-completion.ts";
import { type MetadataReceipt, metadataReceipt } from "../requests/policies.ts";

export const programChangedReceipt = metadataReceipt(
  "program-changed",
  (value) => {
    if (value !== true) throw new TypeError("Invalid program change receipt");
    return true;
  },
);
export const programCreatedReceipt = metadataReceipt(
  "program-created",
  (value) => {
    if (typeof value !== "string" || !value) {
      throw new TypeError("Invalid created program receipt");
    }
    return value;
  },
);

type Fence = { key: Readonly<ReceiptKey>; expectedSeq: number };
export type ProgramChanges = {
  programs: { user: string }[];
  execution: boolean;
  signing: boolean;
  order: ReturnType<ProjectOrderStore["pendingChanges"]>;
  topologyUser?: string;
};
export type ProgramOwnerEvidence = readonly {
  root: string;
  repository: string;
  owner: string;
}[];
type Owners = { owners: ProgramOwnerEvidence };
type Completion<I, T = true> = {
  input: Fence & I;
  result: { record: Readonly<RequestRecord>; value: T } & ProgramChanges;
};

export type ProgramCompletionCommands = {
  "programs.create": Completion<{ name: string; projects?: string[] }, string>;
  "programs.rename": Completion<{ id: string; name: string }>;
  "programs.move": Completion<{ id: string; target: ProjectMoveTarget }>;
  "programs.delete": Completion<{ id: string } & Owners>;
  "programs.assign": Completion<ProgramAssign & Owners>;
  "programs.auto": Completion<{ value: boolean } & Owners>;
  "execution.set": Completion<
    { target: ExecutionScope; setting: ExecutionSetting }
  >;
  "execution.paths.edit": Completion<{
    target: ContainerPathTarget;
    values: readonly ContainerPathOverride[];
  }>;
  "programs.container": Completion<{ container: boolean; template: string }>;
};
export type ProgramMaintenanceCommands = {
  "programs.unassign": {
    input: { user: string; project: string } & Owners;
    result: ProgramChanges;
  };
  "programs.reconcile": {
    input: { user: string; removed: readonly string[] } & Owners;
    result: ProgramChanges;
  };
  "programs.paths.materialize": {
    input: {
      scope: ExecutionScope;
      instance: string;
      values: readonly ContainerPathOverride[];
    };
    result: undefined;
  };
};

/** Join a feature-owned write to its fenced receipt, then collect its facts. */
export function programCommandCompletion(
  requests: Pick<Requests, "transition">,
  changes: ProgramChangeFacts,
  now: () => number = Date.now,
) {
  return function complete<T, R extends T = T>(
    method: keyof ProgramCompletionCommands,
    { key, expectedSeq }: Fence,
    tx: StoreWrite,
    effect: (scope: StoreWrite) => R,
    receipt: MetadataReceipt<T>,
  ) {
    const result = completeLocalTransaction(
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
          throw new Error("Receipt does not match program command");
        }
        return record;
      },
    );
    return { ...result, ...changes(tx) };
  };
}
