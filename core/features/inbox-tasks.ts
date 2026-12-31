// SPDX-License-Identifier: LGPL-3.0-only
import {
  isHydrationLimit,
  isSessionID,
  paginateTasks,
  parseTaskCursor,
  type RpcParams,
  type SessionStructure,
  type TaskDestination,
  type TaskProjectionReceipt,
  type TaskRecord,
  type ViewLease,
} from "@otk/protocol";
import {
  HarnessError,
  isSessionNotFound,
  type SessionIdentity,
} from "@otk/harness";
import type { RequestRecord, Seen, StoreWrite, Tasks } from "@otk/store";
import type { IndexStore } from "../index/store.ts";
import { ExecutionFailure } from "../requests/failures.ts";
import {
  localExecution,
  localResultExecution,
  localWrite,
  preparedLocalExecution,
  readExecution,
} from "../requests/policies.ts";
import { object, sessionID, text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import {
  closedReceipt,
  movedTaskReceipt,
  taskReceipt,
  tasksReceipt,
} from "./inbox-receipts.ts";
import { projectPath } from "./project-scan.ts";

const TASK_MEMBERSHIP_CHANGED = "Task membership changed";
const TASK_SESSION_UNAVAILABLE = "Task membership changed or is unavailable";
const TASK_MEMBERSHIP_CLOSED = "The task closed before membership was saved";
const TASK_OPEN_NOT_MEMBER = "Session is not in this task";

type TaskMove = RpcParams<"tasks.moveSession">;

function editableTask(tasks: Tasks, id: string, expectedRevision?: number) {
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

function moveTaskRoot(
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

function reopenTask(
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

function closeTask(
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

function promoteTaskRoot(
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

export async function prepareTaskHierarchy(
  ctx: RpcContext,
  index: IndexStore,
  id: string,
): Promise<void> {
  const hierarchy = index.hierarchy;
  const { identities } = ctx.sessionReads;
  const signal = ctx.execution?.signal ?? ctx.request?.signal;
  if (
    !index.getMetadata(id)?.deleted &&
    hierarchy.node(id)?.ancestry !== "complete"
  ) {
    const ready = identities([id], signal, "user", "destination").then((rows) =>
      hierarchy.prepare(rows, identities, signal)
    );
    await (ctx.execution?.wait?.(ready) ?? ready);
  }
  signal?.throwIfAborted();
}

/** Single server projection of a session's task destination from hierarchy + tasks. */
export function projectTaskDestination(
  index: IndexStore,
  tasks: ReadonlyMap<string, TaskRecord>,
  id: string,
): TaskDestination | null {
  const hierarchy = index.hierarchy;
  const node = hierarchy.node(id), directory = hierarchy.directory(id);
  if (!node || !directory) return null;
  const task = node.taskID ? tasks.get(node.taskID) : undefined;
  return {
    directory,
    hierarchy: node,
    ...(task ? { task } : {}),
    ...(index.getMetadata(id)?.deleted ? { deleted: true } : {}),
  };
}

export function registerInboxTasks(
  rpc: RpcRegistry,
  s: { tasks: Tasks; seen: Seen },
  user: () => string,
  strings: (p: Record<string, unknown>, name: string) => string[],
  o: {
    index: IndexStore;
    tasks: ReadonlyMap<string, TaskRecord>;
    taskProjection(ids: string[], roots: string[]): TaskProjectionReceipt;
    opened: ReadonlyMap<string, ReadonlyMap<string, number | null>>;
    directory(view: ViewLease): string | undefined;
  },
): void {
  function projectTask(record: Readonly<RequestRecord>): TaskProjectionReceipt {
    const task = taskReceipt.restore(record);
    return o.taskProjection(
      [task.id],
      o.tasks.get(task.id)?.sessions ?? task.sessions,
    );
  }

  async function taskDestination(
    ctx: RpcContext,
    id: string,
  ): Promise<TaskDestination | null> {
    await prepareTaskHierarchy(ctx, o.index, id);
    return publishedTaskDestination(id);
  }

  async function acquireDestinationMetadata(
    ctx: RpcContext,
    id: string,
  ): Promise<boolean> {
    const signal = ctx.execution?.signal ?? ctx.request?.signal;
    signal?.throwIfAborted();
    try {
      const ready = ctx.sessionReads.getSession(id, signal, "destination");
      await (ctx.execution?.wait?.(ready) ?? ready);
    } catch (error) {
      signal?.throwIfAborted();
      if (
        isSessionNotFound(error) ||
        error instanceof ExecutionFailure &&
          error.failure.code === "session.missing"
      ) return false;
      throw error;
    }
    signal?.throwIfAborted();
    return true;
  }

  function publishedTaskDestination(id: string): TaskDestination | null {
    return projectTaskDestination(o.index, o.tasks, id);
  }

  function checkTaskRoot(
    root: string,
    directory: string,
    sessionID = root,
    id?: string,
  ): void {
    const hierarchy = o.index.hierarchy;
    const node = hierarchy.node(sessionID);
    if (
      node?.rootID !== root || (node.taskID && node.taskID !== id) ||
      o.index.getMetadata(sessionID)?.deleted ||
      o.index.getMetadata(root)?.deleted
    ) {
      throw new HarnessError(
        "params",
        TASK_SESSION_UNAVAILABLE,
      );
    }
    const source = hierarchy.directory(root);
    if (
      !source ||
      hierarchy.repository(source) !== hierarchy.repository(directory)
    ) {
      throw new HarnessError("params", "Session belongs to another project");
    }
  }

  function taskMembershipRevision(id: string): number {
    return editableTask(s.tasks, id).closeRevision ?? 0;
  }

  const sessions = (p: Record<string, unknown>) => {
    const values = strings(p, "sessions");
    if (!values.every(isSessionID)) {
      throw new HarnessError("params", "Expected qualified session IDs");
    }
    return values;
  };
  rpc.register("tasks.list", {
    execution: readExecution((p: { directory?: string }) => ({
      directory: p.directory,
    })),
    params(p) {
      const directory = p.directory === undefined
        ? undefined
        : projectPath(text(p, "directory")!);
      const cursor = text(p, "cursor", true);
      if (cursor !== undefined && !parseTaskCursor(cursor)) {
        throw new HarnessError("params", "Expected task list cursor");
      }
      let limit: number | undefined;
      if (p.limit !== undefined) {
        if (!isHydrationLimit(p.limit)) {
          throw new HarnessError("params", "Expected task list limit 1..500");
        }
        limit = p.limit;
      }
      return { directory, cursor, limit };
    },
    handler: (ctx, { directory, cursor, limit }) => {
      const selected = ctx.request?.view?.();
      const project = directory ?? (selected && o.directory(selected));
      if (ctx.request && !project) return [];
      const tasks = s.tasks.list(project);
      return cursor === undefined && limit === undefined
        ? tasks
        : paginateTasks(tasks, cursor, limit);
    },
  });
  rpc.register("tasks.sessionsList", {
    execution: readExecution((p: { taskID: string }) => ({
      resource: p.taskID,
    })),
    params: (p) => ({ taskID: text(p, "taskID")! }),
    handler: async (ctx, { taskID }) => {
      const task = o.tasks.get(taskID) ?? s.tasks.getMany([taskID])[0];
      if (!task) return [];
      const signal = ctx.execution?.signal ?? ctx.request?.signal;
      const priority = ctx.execution?.admission === "background"
        ? "background"
        : "user";
      const ids = new Set<string>(task.sessions);
      for (const id of o.index.hierarchy.members(taskID)) ids.add(id);
      if (!ids.size) return [];
      const missing = [...ids].filter((id) => !o.index.getMetadata(id));
      const fetched = new Map<string, SessionIdentity>();
      if (missing.length) {
        const read = (keys: readonly string[], abort?: AbortSignal) =>
          ctx.sessionReads.identities(keys, abort, priority);
        const rows = await read(missing, signal);
        await o.index.hierarchy.prepare(rows, read, signal);
        for (const row of rows) fetched.set(row.id, row);
      }
      signal?.throwIfAborted();
      const result: SessionStructure[] = [];
      for (const id of ids) {
        const indexed = o.index.getMetadata(id);
        if (indexed?.deleted) continue;
        if (indexed) {
          result.push({
            id: indexed.id,
            directory: indexed.directory,
            ...(indexed.parentID ? { parentID: indexed.parentID } : {}),
            title: indexed.title,
            archived: indexed.archived,
            hierarchy: o.index.hierarchy.node(indexed.id),
            timeCreated: indexed.timeCreated,
          });
          continue;
        }
        const identity = fetched.get(id);
        if (!identity) continue;
        let title = "";
        let timeCreated = 0;
        let archived: boolean | undefined;
        try {
          const full = await ctx.sessionReads.getSession(id, signal);
          title = full.title;
          timeCreated = full.time.created;
          archived = full.archived;
        } catch (error) {
          signal?.throwIfAborted();
          if (
            !isSessionNotFound(error) &&
            !(error instanceof ExecutionFailure &&
              error.failure.code === "session.missing")
          ) throw error;
          continue;
        }
        result.push({
          id: identity.id,
          directory: identity.directory,
          ...(identity.parentID ? { parentID: identity.parentID } : {}),
          title,
          archived,
          hierarchy: o.index.hierarchy.node(identity.id),
          timeCreated,
        });
      }
      return result;
    },
  });
  rpc.register("tasks.destination", {
    execution: readExecution((id: string) => ({ sessionID: id }), true),
    params: (p) => sessionID(p)!,
    handler: async (ctx, id) => {
      const destination = await taskDestination(ctx, id);
      if (!destination || destination.deleted || o.index.getMetadata(id)) {
        return destination;
      }
      const live = await acquireDestinationMetadata(ctx, id);
      const current = publishedTaskDestination(id);
      return live || current?.deleted ? current : null;
    },
  });
  rpc.register("tasks.select", {
    execution: readExecution((p: { id: string }) => ({ resource: p.id }), true),
    params: (p) => ({
      id: text(p, "id")!,
      preferred: sessionID(p, "preferred", true),
    }),
    handler: async (ctx, { id, preferred }) => {
      const attempted = new Set<string>();
      const metadata = new Map<string, boolean>();
      for (;;) {
        const task = o.tasks.get(id);
        if (!task || task.closed) return null;
        const opened = o.opened.get(user());
        const keys = new Set([
          preferred,
          task.reopenSession,
          ...task.sessions,
          ...o.index.hierarchy.members(id),
        ]);
        let pending: string | undefined;
        let selected: string | undefined;
        for (const key of keys) {
          if (!key || !opened?.has(key) || metadata.get(key) === false) {
            continue;
          }
          const destination = publishedTaskDestination(key);
          const member = destination?.hierarchy.membership;
          if (
            destination && !destination.deleted &&
            member?.kind === "assigned" && member.taskID === id
          ) {
            if (o.index.getMetadata(key) || metadata.has(key)) {
              return { task, sessionID: key, destination };
            }
            selected = key;
            break;
          }
          if (
            !attempted.has(key) && !destination?.deleted &&
            destination?.hierarchy.ancestry !== "complete"
          ) {
            pending = key;
            break;
          }
        }
        if (selected) {
          metadata.set(
            selected,
            await acquireDestinationMetadata(ctx, selected),
          );
        } else if (pending) {
          attempted.add(pending);
          await prepareTaskHierarchy(ctx, o.index, pending);
        } else return { task };
        // Native reads can race a membership write. Re-read the current
        // task and its ordered members after each await, never a stale pair.
      }
    },
  });
  rpc.register("tasks.open", {
    execution: localExecution(
      (p: { id: string }) => ({ resource: p.id }),
      taskReceipt,
    ),
    params(p) {
      if (
        !Number.isSafeInteger(p.closeRevision) || Number(p.closeRevision) < 0
      ) {
        throw new HarnessError("params", "Expected task close revision");
      }
      return {
        id: text(p, "id")!,
        sessionID: sessionID(p)!,
        closeRevision: Number(p.closeRevision),
        explicit: p.explicit === true,
      };
    },
    handler: (ctx, { id, sessionID, closeRevision, explicit }) => {
      const node = o.index.hierarchy.node(sessionID);
      if (node?.taskID !== id || !node.rootID) {
        throw new HarnessError("params", TASK_OPEN_NOT_MEMBER);
      }
      const input = {
        id,
        sessionID,
        root: node.rootID,
        closeRevision,
        retain: explicit && !o.index.getMetadata(sessionID)?.deleted,
      };
      return localWrite(
        ctx,
        (tx) => reopenTask(s.tasks, s.seen, tx, input, user()),
        taskReceipt,
      );
    },
  });
  rpc.register("tasks.create", {
    execution: preparedLocalExecution(
      (p: { directory: string }) => ({ directory: p.directory }),
      taskReceipt,
    ),
    params: (p) => ({
      directory: projectPath(text(p, "directory")!),
      name: text(p, "name")!,
      sessions: p.sessions === undefined ? [] : sessions(p),
    }),
    handler: async (ctx, p) => {
      for (const id of p.sessions) await taskDestination(ctx, id);
      for (const id of p.sessions) checkTaskRoot(id, p.directory);
      return localWrite(
        ctx,
        (tx) => s.tasks.create(p.directory, p.name, p.sessions, tx),
        taskReceipt,
      );
    },
  });
  rpc.register("tasks.promote", {
    execution: {
      ...preparedLocalExecution(
        (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
        taskReceipt,
      ),
      taskProjection: projectTask,
    },
    params: (p) => ({
      sessionID: sessionID(p)!,
      name: text(p, "name", true),
    }),
    handler: async (ctx, p) => {
      const target = await taskDestination(ctx, p.sessionID);
      const member = target?.hierarchy.membership;
      if (!member || member.kind === "pending" || target?.deleted) {
        throw new HarnessError("params", "Session ancestry is unavailable");
      }
      if (member.kind === "assigned") {
        return localWrite(ctx, () => s.tasks.get(member.taskID), taskReceipt);
      }
      const root = member.rootID;
      const directory = o.index.hierarchy.directory(root)!;
      const name = p.name ?? o.index.getMetadata(root)?.title ??
        (await ctx.sessionReads.getSession(root, ctx.execution?.signal))
          .title;
      const current = o.index.hierarchy.node(p.sessionID)?.membership;
      if (current?.kind === "assigned") {
        return localWrite(ctx, () => s.tasks.get(current.taskID), taskReceipt);
      }
      if (current?.kind !== "unassigned" || current.rootID !== root) {
        throw new HarnessError("params", TASK_MEMBERSHIP_CHANGED);
      }
      const create = { directory, name };
      return localWrite(
        ctx,
        (tx) => promoteTaskRoot(s.tasks, tx, root, create),
        taskReceipt,
      );
    },
  });
  rpc.register("tasks.rename", {
    execution: {
      ...localExecution(
        (p: { id: string }) => ({ resource: p.id }),
        taskReceipt,
      ),
      taskProjection: projectTask,
    },
    params: (p) => ({ id: text(p, "id")!, name: text(p, "name")! }),
    handler: (ctx, p) =>
      localWrite(
        ctx,
        (tx) => s.tasks.rename(p.id, p.name, tx),
        taskReceipt,
      ),
  });
  rpc.register("tasks.reorder", {
    execution: localExecution(
      (p: { directory: string }) => ({ directory: p.directory }),
      tasksReceipt,
    ),
    params: (p) => ({
      directory: projectPath(text(p, "directory")!),
      ids: strings(p, "ids"),
    }),
    handler: (ctx, p) =>
      localWrite(
        ctx,
        (tx) => s.tasks.reorder(p.directory, p.ids, tx),
        tasksReceipt,
      ),
  });
  rpc.register("tasks.close", {
    execution: {
      ...localResultExecution(
        (id: string) => ({ resource: id }),
        closedReceipt,
        () => null,
      ),
      taskProjection(record) {
        const id = record.scope_resource;
        return id
          ? o.taskProjection([id], o.tasks.get(id)?.sessions ?? [])
          : undefined;
      },
    },
    params: (p) => text(p, "id")!,
    handler: (ctx, id) => {
      const owner = user();
      const members = o.opened.get(owner)?.size
        ? o.index.hierarchy.members(id)
        : [];
      localWrite(
        ctx,
        (tx) => closeTask(s.tasks, s.seen, tx, id, owner, members),
        closedReceipt,
      );
      return null;
    },
  });
  const member = (p: Record<string, unknown>) => ({
    id: text(p, "id")!,
    sessionID: sessionID(p)!,
  });
  rpc.register("tasks.addSession", {
    execution: {
      ...preparedLocalExecution(
        (p: { sessionID: string; id: string }) => ({
          sessionID: p.sessionID,
          resource: p.id,
        }),
        taskReceipt,
      ),
      ordering: "target",
      taskProjection: projectTask,
    },
    params: member,
    handler: async (ctx, p) => {
      const revision = taskMembershipRevision(p.id);
      const target = await taskDestination(ctx, p.sessionID);
      const root = target?.hierarchy.rootID;
      if (!root || target.deleted) {
        throw new HarnessError(
          "params",
          "Session ancestry is unavailable",
        );
      }
      checkTaskRoot(
        root,
        editableTask(s.tasks, p.id, revision).directory,
        p.sessionID,
        p.id,
      );
      return localWrite(
        ctx,
        (tx) => s.tasks.addSession(p.id, root, tx),
        taskReceipt,
      );
    },
  });
  rpc.register("tasks.removeSession", {
    execution: {
      ...localExecution(
        (p: { sessionID: string; id: string }) => ({
          sessionID: p.sessionID,
          resource: p.id,
        }),
        taskReceipt,
      ),
      ordering: "target",
    },
    params: member,
    handler: (ctx, p) =>
      localWrite(
        ctx,
        (tx) => s.tasks.removeSession(p.id, p.sessionID, tx),
        taskReceipt,
      ),
  });
  rpc.register("tasks.moveSession", {
    execution: {
      ...preparedLocalExecution(
        (p: TaskMove) => ({ sessionID: p.sessionID, resource: p.id }),
        movedTaskReceipt,
      ),
      ordering: "target",
      taskProjection(record) {
        const id = record.scope_resource, root = record.scope_session;
        if (!id || !root) return;
        const result = movedTaskReceipt.restore(record);
        return o.taskProjection(
          result && result.id !== id ? [id, result.id] : [id],
          [root],
        );
      },
    },
    params(p): TaskMove {
      const target = object(p.destination);
      const kind = target.kind;
      if (kind !== "task" && kind !== "discovered" && kind !== "new") {
        throw new HarnessError("params", "Expected a task destination");
      }
      return {
        ...member(p),
        destination: kind === "task"
          ? { kind, id: text(target, "id")! }
          : kind === "new"
          ? { kind, name: text(target, "name")! }
          : { kind },
      };
    },
    handler: async (ctx, p) => {
      const { id, sessionID, destination } = p;
      const fromRevision = taskMembershipRevision(id);
      const toRevision = destination.kind === "task"
        ? taskMembershipRevision(destination.id)
        : undefined;
      await taskDestination(ctx, sessionID);
      const from = editableTask(s.tasks, id, fromRevision);
      const to = destination.kind === "task"
        ? editableTask(s.tasks, destination.id, toRevision)
        : undefined;
      if (s.tasks.owner(sessionID) !== id) {
        throw new HarnessError("params", TASK_MEMBERSHIP_CHANGED);
      }
      checkTaskRoot(sessionID, to?.directory ?? from.directory, sessionID, id);
      return localWrite(
        ctx,
        (tx) => moveTaskRoot(s.tasks, tx, p, fromRevision, toRevision),
        movedTaskReceipt,
      );
    },
  });
  rpc.register("tasks.sessions", {
    execution: {
      ...preparedLocalExecution(
        (p: { id: string }) => ({ resource: p.id }),
        taskReceipt,
      ),
      ordering: "target",
    },
    params: (p) => ({ id: text(p, "id")!, sessions: sessions(p) }),
    handler: async (ctx, p) => {
      const revision = taskMembershipRevision(p.id);
      for (const id of p.sessions) await taskDestination(ctx, id);
      const task = editableTask(s.tasks, p.id, revision);
      for (const id of p.sessions) checkTaskRoot(id, task.directory, id, p.id);
      return localWrite(
        ctx,
        (tx) => s.tasks.sessions(p.id, p.sessions, tx),
        taskReceipt,
      );
    },
  });
}
