// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import { isSessionID } from "@otk/protocol";
import type {
  DurableStore,
  PermissionChange,
  PermissionStore,
  ReceiptKey,
  RequestRecord,
  Requests,
  StoreWrite,
  WriterPublication,
  WriterRegistry,
} from "@otk/store";
import { completeLocalTransaction } from "../requests/local-completion.ts";
import { type MetadataReceipt, metadataReceipt } from "../requests/policies.ts";
import { object } from "../ws/params.ts";

export const policyReceipt = metadataReceipt(
  "approval-policy",
  function parsePolicy(value) {
    const snapshot = object(value);
    if (
      !Array.isArray(snapshot.enabled) ||
      !snapshot.enabled.every(isSessionID) ||
      !Number.isSafeInteger(snapshot.revision) || Number(snapshot.revision) < 0
    ) throw new TypeError("Invalid approval policy receipt");
    return {
      enabled: [...snapshot.enabled] as string[],
      revision: Number(snapshot.revision),
    };
  },
);

export const projectReceipt = metadataReceipt(
  "approval-project-policy",
  function parseProjectPolicy(value) {
    const { enabled } = object(value);
    if (typeof enabled !== "boolean") {
      throw new TypeError("Invalid project approval policy receipt");
    }
    return { enabled };
  },
);

type Fence = { key: Readonly<ReceiptKey>; expectedSeq: number };
type Changes = { approvals: PermissionChange[] };
type Completion<I, R> = {
  input: Fence & I;
  result: { record: Readonly<RequestRecord>; value: R } & Changes;
};
type SessionChoice = {
  sessionID: string;
  enabled: boolean | null;
  root?: boolean;
  deleted: boolean;
  retirement: number;
};
type ProjectChoice = {
  instance: string;
  projectID: string;
  enabled: boolean;
  expected: boolean;
};

export type ApprovalCompletionCommands = {
  "permission.auto": Completion<
    SessionChoice,
    ReturnType<typeof policyReceipt.restore>
  >;
  "permission.project.set": Completion<ProjectChoice, { enabled: boolean }>;
};

type ActivityStart = Parameters<PermissionStore["start"]>[0];
type ActivityEnd = Parameters<PermissionStore["finish"]>[1];
type ActivityAdmission = {
  activity: ActivityStart;
  ancestors: string[];
  recovering?: true;
};
export type ApprovalActivityStart =
  | { state: "started"; id: number }
  | { state: "confirmed" | "unconfirmed" };

export type ApprovalWriteCommands = ApprovalCompletionCommands & {
  "permission.clear": {
    input: { sessionID: string; retirement: number };
    result: Changes;
  };
  "permission.activity.start": {
    input: ActivityAdmission;
    result: ApprovalActivityStart & Changes;
  };
  "permission.activity.finish": {
    input: { id: number; result: ActivityEnd };
    result: Changes;
  };
};

export type ApprovalWritePort = Pick<
  DurableStore<ApprovalWriteCommands, unknown>,
  "execute"
>;

const SESSION_GONE = "Session is no longer available";
const PROJECT_CONFLICT = "The project approval setting changed elsewhere";

/** Native topology is proved outside SQLite. Re-read stored overrides here;
 * a callback which retires the witness can reach this transaction first. */
export function writeSessionChoice(
  store: PermissionStore,
  input: SessionChoice,
  currentRetirement: number,
  tx: StoreWrite,
): boolean {
  const previous = store.sessionPolicy(input.sessionID);
  const deleted = input.deleted || input.retirement !== currentRetirement;
  if (input.enabled === true && (deleted || input.root !== true)) {
    throw new HarnessError("permission", SESSION_GONE);
  }
  const root = input.root ?? (previous !== undefined);
  // Legacy callers can clear a helper's stale row, but not set one.
  const choice = input.enabled === false && (deleted || !root)
    ? null
    : input.enabled;
  store.setAuto(input.sessionID, choice, tx);
  return previous !== (choice ?? undefined);
}

export function writeProjectChoice(
  store: PermissionStore,
  input: ProjectChoice,
  tx: StoreWrite,
): { enabled: boolean } {
  if (store.projectPolicy(input.instance, input.projectID) !== input.expected) {
    throw new HarnessError("project.conflict", PROJECT_CONFLICT);
  }
  store.setProject(input.instance, input.projectID, input.enabled, tx);
  return { enabled: input.enabled };
}

export function beginApprovalActivity(
  store: PermissionStore,
  { activity, ancestors, recovering }: ActivityAdmission,
  tx?: StoreWrite,
): ApprovalActivityStart {
  const { session, requestID, source, owner, reply } = activity;
  if (store.confirmed(session, requestID)) return { state: "confirmed" };
  if (recovering && source === "manual" && owner !== undefined) {
    const id = store.manualStart(session, requestID, owner, reply);
    if (id !== undefined) return { state: "started", id };
  }
  if (store.unconfirmed(session, requestID)) return { state: "unconfirmed" };
  return { state: "started", id: store.start(activity, ancestors, tx) };
}

/** Approval policy and its replayable receipt use the same worker transaction.
 * The worker-local revision advances only for committed policy changes. */
export function approvalWriteRegistry(
  store: PermissionStore,
  requests: Requests,
  now: () => number = Date.now,
): WriterRegistry<ApprovalWriteCommands> {
  let revision = 0;
  const retirements = new Map<string, number>();

  function nextRevision(tx: StoreWrite): number {
    if (!store.pendingChanges(tx).some(({ kind }) => kind === "policy")) {
      return revision;
    }
    const next = revision + 1;
    store.db.afterCommit(tx, function commitApprovalRevision() {
      revision = next;
    });
    return next;
  }

  function complete<T>(
    method: keyof ApprovalCompletionCommands,
    { key, expectedSeq }: Fence,
    tx: StoreWrite,
    write: (scope: StoreWrite) => T,
    receipt: MetadataReceipt<T>,
  ) {
    const result = completeLocalTransaction(
      tx,
      write,
      receipt.encode,
      receipt.validate,
      function finishApprovalReceipt(patch, scope) {
        const record = requests.transition(key, expectedSeq, {
          ...patch,
          updated_at: now(),
        }, scope);
        if (record.method !== method || record.execution !== "local") {
          throw new Error("Receipt does not match approval command");
        }
        return record;
      },
    );
    return { ...result, approvals: store.pendingChanges(tx) };
  }

  return {
    "permission.auto": function completeSessionChoice(input, tx) {
      return complete(
        "permission.auto",
        input,
        tx,
        function setSessionChoice(scope) {
          writeSessionChoice(
            store,
            input,
            retirements.get(input.sessionID) ?? 0,
            scope,
          );
          return { enabled: store.enabled(), revision: nextRevision(scope) };
        },
        policyReceipt,
      );
    },
    "permission.project.set": function completeProjectChoice(input, tx) {
      return complete(
        "permission.project.set",
        input,
        tx,
        function setProjectChoice(scope) {
          const value = writeProjectChoice(store, input, scope);
          nextRevision(scope);
          return value;
        },
        projectReceipt,
      );
    },
    "permission.clear": function clearRetiredChoice(
      { sessionID, retirement },
      tx,
    ) {
      store.setAuto(sessionID, null, tx);
      nextRevision(tx);
      store.db.afterCommit(tx, function commitApprovalRetirement() {
        retirements.set(sessionID, retirement);
      });
      return { approvals: store.pendingChanges(tx) };
    },
    "permission.activity.start": function startReplyJournal(
      input,
      tx,
    ) {
      const result = beginApprovalActivity(store, input, tx);
      return { ...result, approvals: store.pendingChanges(tx) };
    },
    "permission.activity.finish": function finishReplyJournal(
      { id, result },
      tx,
    ) {
      store.finish(id, result, tx);
      return { approvals: store.pendingChanges(tx) };
    },
  };
}

/** Apply only at DurableStore's acknowledged WAL visibility edge. */
export function projectApprovalAcks(store: PermissionStore) {
  return function applyApprovalAck(
    { value }: WriterPublication<ApprovalWriteCommands>,
  ): undefined {
    for (const change of value.approvals) store.publishCommitted(change);
    return undefined;
  };
}

export async function acknowledgedApprovalValue<T>(
  completion: Promise<{ value: T }>,
): Promise<T> {
  try {
    return (await completion).value;
  } catch (error) {
    if (
      error instanceof Error && error.name === "WriterRejected" &&
      error.cause === undefined
    ) {
      if (error.message === SESSION_GONE) {
        throw new HarnessError("permission", SESSION_GONE);
      }
      if (error.message === PROJECT_CONFLICT) {
        throw new HarnessError("project.conflict", PROJECT_CONFLICT);
      }
    }
    throw error;
  }
}
