// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type { ContentSession, RpcResult } from "@otk/protocol";
import type {
  ProjectChange,
  Projects,
  ReceiptKey,
  RequestRecord,
  Requests,
  Seen,
  SeenChange,
  StoreWrite,
  TaskChange,
  Tasks,
  WriterPublication,
  WriterRegistry,
} from "@otk/store";
import { completeLocalTransaction } from "../requests/local-completion.ts";
import type { MetadataReceipt } from "../requests/policies.ts";
import { inboxWriterRejection } from "../storage/inbox-acks.ts";
import type { ApplicationWrite } from "../storage/durable-commands.ts";
import {
  pendingTaskCreate,
  placedTaskCreate,
  projectSessionReceipt,
} from "./inbox-receipts.ts";
import { createdReceipt, decodeCreatedSession } from "./session-receipts.ts";

const TASK_DESTINATION_MISMATCH =
  "Created session does not match the captured task";

type Destination = { directory: string; taskID?: string; name?: string };
/** A matching repository (which may span checkouts) is proved by the hierarchy owner. */
export type ForkPlacement = {
  directory: string;
  taskID?: string;
  reopen?: true;
};

export function requireCreatedTaskMatch(matches: boolean): void {
  if (!matches) throw new HarnessError("params", TASK_DESTINATION_MISMATCH);
}

/** Shared transaction body for direct composition and the writer. The fork
 * caller has already validated topology; the task's persisted directory is
 * rechecked within the committing write. */
export function placeCreatedTask(
  tasks: Tasks,
  seen: Seen,
  principal: string,
  session: ContentSession,
  { directory, taskID, name, reopen }: Destination & { reopen?: true },
  tx: StoreWrite,
): RpcResult<"tasks.createSession"> {
  const before = taskID ? tasks.get(taskID) : undefined;
  requireCreatedTaskMatch(
    !session.parentID && (reopen === true || session.directory === directory) &&
      (!before || before.directory === directory),
  );
  let task = before
    ? tasks.addSession(before.id, session.id, tx)
    : tasks.create(directory, name ?? (session.title || "New task"), [
      session.id,
    ], tx);
  if (task.closed && reopen) {
    task = tasks.reopen(task.id, task.closeRevision ?? 0, session.id, tx);
  }
  seen.setOpened(principal, session.id, true, tx);
  return { task, session };
}

type Data<T> = T extends object ? { [K in keyof T]: Data<T[K]> } : T;
type Fence = { key: Readonly<ReceiptKey>; expectedSeq: number };
type Completion<R, I = unknown> = {
  input: Fence & I;
  result: {
    record: Readonly<RequestRecord>;
    value: Data<R>;
    createdChanges: {
      tasks: Data<TaskChange>[];
      seen: Data<SeenChange>[];
      projects: Data<ProjectChange>[];
    };
  };
};

export type CreatedSessionCompletionCommands = {
  "session.create": Completion<ContentSession>;
  "session.fork": Completion<ContentSession, { placement?: ForkPlacement }>;
  "tasks.createSession": Completion<RpcResult<"tasks.createSession">>;
  "projects.add": Completion<RpcResult<"projects.add">, { activated?: true }>;
};

export type ProjectAddSaveCommand = {
  "projects.saveCreated": {
    input: Readonly<ReceiptKey>;
    result: { projects: Data<ProjectChange>[] };
  };
};

export function isCreatedSessionCompletion(
  name: string,
): name is keyof CreatedSessionCompletionCommands {
  switch (name) {
    case "session.create":
    case "session.fork":
    case "tasks.createSession":
    case "projects.add":
      return true;
    default:
      return false;
  }
}

export function createdSessionCompletionRegistry(
  tasks: Tasks,
  seen: Seen,
  projects: Projects,
  requests: Requests,
  now: () => number = Date.now,
): WriterRegistry<CreatedSessionCompletionCommands & ProjectAddSaveCommand> {
  function complete<T>(
    method: keyof CreatedSessionCompletionCommands,
    { key, expectedSeq }: Fence,
    tx: StoreWrite,
    effect: (record: RequestRecord, scope: StoreWrite) => T,
    receipt: MetadataReceipt<T>,
  ) {
    const before = requests.get(key);
    if (!before || before.seq !== expectedSeq) {
      throw new Error("Request sequence conflict");
    }
    if (
      before.method !== method || before.execution !== "native" ||
      before.dispatched_at === null
    ) {
      throw new Error("Receipt does not match created session command");
    }
    const result = completeLocalTransaction(
      tx,
      (scope) => effect(before, scope),
      receipt.encode,
      receipt.validate,
      (patch, scope) =>
        requests.transition(key, expectedSeq, {
          ...patch,
          updated_at: now(),
        }, scope),
    );
    return {
      ...result,
      createdChanges: {
        tasks: tasks.pendingChanges(tx),
        seen: seen.pendingChanges(tx),
        projects: projects.pendingChanges(tx),
      },
    };
  }

  return {
    "projects.saveCreated": function saveCreatedProject(key, tx) {
      // Recovery can repeat this idempotent save, but only from the fenced
      // native outcome. The checkpoint stays nonterminal until placement.
      const record = requests.get(key);
      if (
        !record || record.method !== "projects.add" ||
        record.execution !== "native" || record.dispatched_at === null ||
        record.state === "succeeded" || record.state === "failed" ||
        record.state === "released"
      ) throw new Error("Receipt does not match saved project command");
      const session = createdReceipt.restore(record);
      requireCreatedTaskMatch(!session.parentID);
      projects.activate(record.principal, session.directory, tx);
      return { projects: projects.pendingChanges(tx) };
    },
    "session.create": function completeSessionCreate(input, tx) {
      return complete("session.create", input, tx, (record, scope) => {
        const session = createdReceipt.restore(record);
        projects.activate(record.principal, session.directory, scope);
        return session;
      }, createdReceipt);
    },
    "session.fork": function completeSessionFork(input, tx) {
      return complete("session.fork", input, tx, (record, scope) => {
        const session = createdReceipt.restore(record);
        if (input.placement) {
          placeCreatedTask(
            tasks,
            seen,
            record.principal,
            session,
            input.placement,
            scope,
          );
        }
        projects.activate(record.principal, session.directory, scope);
        return session;
      }, createdReceipt);
    },
    "tasks.createSession": function completeTaskSessionCreate(input, tx) {
      return complete("tasks.createSession", input, tx, (record, scope) => {
        const pending = pendingTaskCreate.restore(record);
        if (
          !pending.confirmed ||
          pending.kind === "identity" && pending.key !== pending.confirmed.id
        ) {
          throw new Error("Missing confirmed task session creation");
        }
        const session = decodeCreatedSession(pending.confirmed);
        const result = placeCreatedTask(
          tasks,
          seen,
          record.principal,
          session,
          {
            directory: pending.directory,
            name: pending.name,
            taskID: record.scope_resource ?? undefined,
          },
          scope,
        );
        projects.activate(record.principal, session.directory, scope);
        return result;
      }, placedTaskCreate);
    },
    "projects.add": function completeProjectAdd(input, tx) {
      return complete("projects.add", input, tx, (record, scope) => {
        const session = createdReceipt.restore(record);
        placeCreatedTask(tasks, seen, record.principal, session, {
          directory: session.directory,
        }, scope);
        if (!input.activated) {
          projects.activate(record.principal, session.directory, scope);
        }
        return {
          ...projects.get(record.principal, session.directory),
          sessionID: session.id,
        };
      }, projectSessionReceipt);
    },
  };
}

/** Install owner facts in direct composition order, only after worker ack. */
export function projectCreatedSessionAcks(
  tasks: Tasks,
  seen: Seen,
  projects: Projects,
) {
  return function applyCreatedSessionAck(
    publication: WriterPublication<ApplicationWrite>,
  ): undefined {
    if (publication.name === "projects.saveCreated") {
      for (const change of publication.value.projects) {
        projects.publishCommitted(change);
      }
      return undefined;
    }
    const { value } = publication;
    if (!value || typeof value !== "object" || !("createdChanges" in value)) {
      return undefined;
    }
    for (const change of value.createdChanges.tasks) {
      tasks.publishCommitted(change);
    }
    for (const change of value.createdChanges.seen) {
      seen.publishCommitted(change);
    }
    for (const change of value.createdChanges.projects) {
      projects.publishCommitted(change);
    }
    return undefined;
  };
}

export async function acknowledgedCreatedSession<T>(
  command: Promise<{ value: T }>,
): Promise<T> {
  try {
    return (await command).value;
  } catch (error) {
    if (inboxWriterRejection(error) === TASK_DESTINATION_MISMATCH) {
      requireCreatedTaskMatch(false);
    }
    throw error;
  }
}
