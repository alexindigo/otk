// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type { RpcParams } from "@otk/protocol";
import type { Seen, StoreWrite, Tasks } from "@otk/store";

export const TASK_MEMBERSHIP_CHANGED = "Task membership changed";
export const TASK_SESSION_UNAVAILABLE =
  "Task membership changed or is unavailable";
export const TASK_MEMBERSHIP_CLOSED =
  "The task closed before membership was saved";
export const TASK_OPEN_NOT_MEMBER = "Session is not in this task";
export const TASK_CLOSE_REFRESH = "Task close needs current ancestry witnesses";

export function editableTask(
  tasks: Tasks,
  id: string,
  expectedRevision?: number,
) {
  const task = tasks.get(id);
  if (
    task.closed ||
    expectedRevision !== undefined &&
      (task.closeRevision ?? 0) !== expectedRevision
  ) {
    throw new HarnessError("params", TASK_MEMBERSHIP_CLOSED);
  }
  return task;
}

/** Native ancestry is proved by the handler; explicit ownership lives here. */
export function requireTaskRoots(tasks: Tasks, roots: string[], id?: string) {
  if (Object.values(tasks.owners(roots)).some((owner) => owner !== id)) {
    throw new HarnessError("params", TASK_SESSION_UNAVAILABLE);
  }
}

export type TaskMove = RpcParams<"tasks.moveSession">;
export function moveTaskRoot(
  tasks: Tasks,
  tx: StoreWrite,
  { id, sessionID, destination }: TaskMove,
  fromRevision: number,
  toRevision?: number,
) {
  const from = editableTask(tasks, id, fromRevision);
  const to = destination.kind === "task"
    ? editableTask(tasks, destination.id, toRevision)
    : undefined;
  if (tasks.owner(sessionID) !== id) {
    throw new HarnessError("params", TASK_MEMBERSHIP_CHANGED);
  }
  if (to?.id === id) return from;
  tasks.removeSession(id, sessionID, tx);
  if (to) return tasks.addSession(to.id, sessionID, tx);
  return destination.kind === "new"
    ? tasks.create(from.directory, destination.name, [sessionID], tx)
    : null;
}

export function reopenTask(
  tasks: Tasks,
  seen: Seen,
  tx: StoreWrite,
  input: {
    id: string;
    sessionID: string;
    closeRevision: number;
    retain: boolean;
  },
  user: string,
) {
  const task = tasks.reopen(input.id, input.closeRevision, input.sessionID, tx);
  if (input.retain) seen.setOpened(user, input.sessionID, true, tx);
  return task;
}

export function closeTask(
  tasks: Tasks,
  seen: Seen,
  tx: StoreWrite,
  id: string,
  user: string,
  members: readonly string[],
) {
  for (const member of seen.openedAmong(user, members)) {
    seen.setOpened(user, member, false, tx);
  }
  tasks.close(id, tx);
  return { taskID: id, closed: true as const };
}

export function promoteTaskRoot(
  tasks: Tasks,
  tx: StoreWrite,
  root: string,
  create?: { directory: string; name: string },
) {
  const owner = tasks.owner(root);
  if (owner) return tasks.get(owner);
  if (!create) throw new HarnessError("params", TASK_MEMBERSHIP_CHANGED);
  return tasks.create(create.directory, create.name, [root], tx);
}
