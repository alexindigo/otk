// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type {
  ReceiptKey,
  RequestRecord,
  Requests,
  Seen,
  SeenChange,
  StoreWrite,
  TaskChange,
  TaskRecord,
  Tasks,
  WriterRegistry,
} from "@otk/store";
import {
  acknowledgeReceipt,
  closedReceipt,
  movedTaskReceipt,
  openedReceipt,
  seenReceipt,
  taskReceipt,
  tasksReceipt,
} from "../features/inbox-receipts.ts";
import {
  closeTask,
  editableTask,
  moveTaskRoot,
  promoteTaskRoot,
  reopenTask,
  requireTaskRoots,
  TASK_CLOSE_REFRESH,
  TASK_OPEN_NOT_MEMBER,
  type TaskMove,
} from "../features/inbox-task-writes.ts";
import {
  acknowledgeSessions,
  type OpenedWrite,
  type SeenEntry,
  writeSessionOpened,
} from "../features/inbox-seen-writes.ts";
import { completeLocalTransaction } from "../requests/local-completion.ts";
import type { MetadataReceipt } from "../requests/policies.ts";

type DataShape<T> = T extends object ? { [K in keyof T]: DataShape<T[K]> } : T;
type Fence = { key: Readonly<ReceiptKey>; expectedSeq: number };
type Facts = { tasks: DataShape<TaskChange>[]; seen: DataShape<SeenChange>[] };
type Completion<I, R, Extra = unknown> = {
  input: Fence & I;
  result:
    & { record: Readonly<RequestRecord>; value: DataShape<R> }
    & Facts
    & Extra;
};
type Member = { id: string; sessionID: string };

export type InboxCompletionCommands = {
  "tasks.open": Completion<
    Member & { root: string; closeRevision: number; retain: boolean },
    TaskRecord
  >;
  "tasks.create": Completion<
    { directory: string; name: string; sessions: string[] },
    TaskRecord
  >;
  "tasks.promote": Completion<
    { root: string; create?: { directory: string; name: string } },
    TaskRecord
  >;
  "tasks.rename": Completion<{ id: string; name: string }, TaskRecord>;
  "tasks.reorder": Completion<
    { directory: string; ids: string[] },
    TaskRecord[]
  >;
  "tasks.close": Completion<
    { id: string; anchors: string[]; members: string[] },
    { taskID: string; closed: true }
  >;
  "tasks.addSession": Completion<
    { id: string; root: string; revision: number },
    TaskRecord
  >;
  "tasks.removeSession": Completion<Member, TaskRecord>;
  "tasks.moveSession": Completion<
    TaskMove & { fromRevision: number; toRevision?: number },
    TaskRecord | null
  >;
  "tasks.sessions": Completion<
    { id: string; sessions: string[]; revision: number },
    TaskRecord
  >;
  "sessions.seen": Completion<{ entries: SeenEntry[] }, number>;
  "sessions.opened": Completion<
    OpenedWrite,
    boolean,
    { openedSession?: string }
  >;
  "sessions.acknowledge": Completion<
    { sessions: SeenEntry[] },
    { sessions: SeenEntry[] }
  >;
};

export function inboxCompletionRegistry(
  tasks: Tasks,
  seen: Seen,
  requests: Requests,
  now: () => number = Date.now,
): WriterRegistry<InboxCompletionCommands> {
  function complete<T, R extends T = T>(
    method: keyof InboxCompletionCommands,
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
          throw new Error("Receipt does not match inbox command");
        }
        return record;
      },
    );
    return {
      ...result,
      tasks: tasks.pendingChanges(tx),
      seen: seen.pendingChanges(tx),
    };
  }

  return {
    "tasks.open": function completeTaskOpen(input, tx) {
      return complete("tasks.open", input, tx, (scope) => {
        if (tasks.owner(input.root) !== input.id) {
          throw new HarnessError("params", TASK_OPEN_NOT_MEMBER);
        }
        return reopenTask(tasks, seen, scope, input, input.key.principal);
      }, taskReceipt);
    },
    "tasks.create": function completeTaskCreate(input, tx) {
      return complete("tasks.create", input, tx, (scope) => {
        requireTaskRoots(tasks, input.sessions);
        return tasks.create(input.directory, input.name, input.sessions, scope);
      }, taskReceipt);
    },
    "tasks.promote": function completeTaskPromotion(input, tx) {
      return complete(
        "tasks.promote",
        input,
        tx,
        (scope) => promoteTaskRoot(tasks, scope, input.root, input.create),
        taskReceipt,
      );
    },
    "tasks.rename": function completeTaskRename(input, tx) {
      return complete(
        "tasks.rename",
        input,
        tx,
        (scope) => tasks.rename(input.id, input.name, scope),
        taskReceipt,
      );
    },
    "tasks.reorder": function completeTaskReorder(input, tx) {
      return complete(
        "tasks.reorder",
        input,
        tx,
        (scope) => tasks.reorder(input.directory, input.ids, scope),
        tasksReceipt,
      );
    },
    "tasks.close": function completeTaskClose(input, tx) {
      return complete("tasks.close", input, tx, (scope) => {
        const expected = new Set(input.anchors);
        const current = tasks.get(input.id).sessions;
        if (
          current.length !== expected.size ||
          current.some((id) => !expected.has(id))
        ) {
          throw new Error(TASK_CLOSE_REFRESH);
        }
        return closeTask(
          tasks,
          seen,
          scope,
          input.id,
          input.key.principal,
          input.members,
        );
      }, closedReceipt);
    },
    "tasks.addSession": function completeTaskAddSession(input, tx) {
      return complete("tasks.addSession", input, tx, (scope) => {
        editableTask(tasks, input.id, input.revision);
        requireTaskRoots(tasks, [input.root], input.id);
        return tasks.addSession(input.id, input.root, scope);
      }, taskReceipt);
    },
    "tasks.removeSession": function completeTaskRemoveSession(input, tx) {
      return complete(
        "tasks.removeSession",
        input,
        tx,
        (scope) => tasks.removeSession(input.id, input.sessionID, scope),
        taskReceipt,
      );
    },
    "tasks.moveSession": function completeTaskMoveSession(input, tx) {
      return complete(
        "tasks.moveSession",
        input,
        tx,
        (scope) =>
          moveTaskRoot(
            tasks,
            scope,
            input,
            input.fromRevision,
            input.toRevision,
          ),
        movedTaskReceipt,
      );
    },
    "tasks.sessions": function completeTaskSessions(input, tx) {
      return complete("tasks.sessions", input, tx, (scope) => {
        editableTask(tasks, input.id, input.revision);
        requireTaskRoots(tasks, input.sessions, input.id);
        return tasks.sessions(input.id, input.sessions, scope);
      }, taskReceipt);
    },
    "sessions.seen": function completeSessionSeen(input, tx) {
      return complete(
        "sessions.seen",
        input,
        tx,
        (scope) =>
          acknowledgeSessions(
            seen,
            input.key.principal,
            input.entries,
            scope,
          )[0] ?? 0,
        seenReceipt,
      );
    },
    "sessions.opened": function completeSessionOpened(input, tx) {
      const result = complete(
        "sessions.opened",
        input,
        tx,
        (scope) =>
          writeSessionOpened(tasks, seen, scope, input, input.key.principal),
        openedReceipt,
      );
      return {
        ...result,
        ...(result.value === input.opened &&
          { openedSession: input.sessionID }),
      };
    },
    "sessions.acknowledge": function completeSessionAcknowledgement(input, tx) {
      return complete("sessions.acknowledge", input, tx, (scope) => {
        acknowledgeSessions(seen, input.key.principal, input.sessions, scope);
        return { sessions: input.sessions };
      }, acknowledgeReceipt);
    },
  };
}
