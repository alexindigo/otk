// SPDX-License-Identifier: LGPL-3.0-only
import {
  isSessionID,
  type TaskDestination,
  type TaskProjectionReceipt,
  type TaskRecord,
  type ViewLease,
} from "@otk/protocol";
import { HarnessError, isSessionNotFound } from "@otk/harness";
import type { RequestRecord, Seen, Tasks } from "@otk/store";
import type { IndexStore } from "../index/store.ts";
import type {
  LocalCommand,
  LocalCommandResult,
} from "../requests/durable-repository.ts";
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
  acknowledgedInboxValue,
  inboxWriterRejection,
} from "../storage/inbox-acks.ts";
import {
  closedReceipt,
  movedTaskReceipt,
  taskReceipt,
  tasksReceipt,
} from "./inbox-receipts.ts";
import { projectPath } from "./project-scan.ts";
import {
  closeTask,
  editableTask,
  moveTaskRoot,
  promoteTaskRoot,
  reopenTask,
  TASK_CLOSE_REFRESH,
  TASK_MEMBERSHIP_CHANGED,
  TASK_OPEN_NOT_MEMBER,
  TASK_SESSION_UNAVAILABLE,
  type TaskMove,
} from "./inbox-task-writes.ts";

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
    const hierarchy = o.index.hierarchy;
    const node = hierarchy.node(id), directory = hierarchy.directory(id);
    if (!node || !directory) return null;
    const task = node.taskID ? o.tasks.get(node.taskID) : undefined;
    return {
      directory,
      hierarchy: node,
      ...(task ? { task } : {}),
      ...(o.index.getMetadata(id)?.deleted ? { deleted: true } : {}),
    };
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

  function writeCommand<C extends LocalCommand>(
    ctx: RpcContext,
    command: C,
    direct: () => LocalCommandResult<C>["value"],
  ): LocalCommandResult<C>["value"] | Promise<LocalCommandResult<C>["value"]> {
    return ctx.execution?.localCommand
      ? acknowledgedInboxValue(ctx.execution.localCommand(command))
      : direct();
  }

  const sessions = (p: Record<string, unknown>) => {
    const values = strings(p, "sessions");
    if (!values.every(isSessionID)) {
      throw new HarnessError("params", "Expected qualified session IDs");
    }
    return values;
  };
  rpc.register("tasks.list", {
    execution: readExecution((directory: string | undefined) => ({
      directory,
    })),
    params: (p) =>
      p.directory === undefined
        ? undefined
        : projectPath(text(p, "directory")!),
    handler: (ctx, directory) => {
      const selected = ctx.request?.view?.();
      const project = directory ?? (selected && o.directory(selected));
      return ctx.request && !project ? [] : s.tasks.list(project);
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
    execution: {
      ...localExecution(
        (p: { id: string }) => ({ resource: p.id }),
        taskReceipt,
      ),
      durable: "tasks.open",
    },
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
      return writeCommand(
        ctx,
        { name: "tasks.open", input },
        () =>
          localWrite(
            ctx,
            (tx) => reopenTask(s.tasks, s.seen, tx, input, user()),
            taskReceipt,
          ),
      );
    },
  });
  rpc.register("tasks.create", {
    execution: {
      ...preparedLocalExecution(
        (p: { directory: string }) => ({ directory: p.directory }),
        taskReceipt,
      ),
      durable: "tasks.create",
    },
    params: (p) => ({
      directory: projectPath(text(p, "directory")!),
      name: text(p, "name")!,
      sessions: p.sessions === undefined ? [] : sessions(p),
    }),
    handler: async (ctx, p) => {
      for (const id of p.sessions) await taskDestination(ctx, id);
      for (const id of p.sessions) checkTaskRoot(id, p.directory);
      return writeCommand(
        ctx,
        { name: "tasks.create", input: p },
        () =>
          localWrite(
            ctx,
            (tx) => s.tasks.create(p.directory, p.name, p.sessions, tx),
            taskReceipt,
          ),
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
      durable: "tasks.promote",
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
        return writeCommand(
          ctx,
          { name: "tasks.promote", input: { root: member.rootID } },
          () => localWrite(ctx, () => s.tasks.get(member.taskID), taskReceipt),
        );
      }
      const root = member.rootID;
      const directory = o.index.hierarchy.directory(root)!;
      const name = p.name ?? o.index.getMetadata(root)?.title ??
        (await ctx.sessionReads.getSession(root, ctx.execution?.signal))
          .title;
      const current = o.index.hierarchy.node(p.sessionID)?.membership;
      if (current?.kind === "assigned") {
        return writeCommand(
          ctx,
          { name: "tasks.promote", input: { root: current.rootID } },
          () => localWrite(ctx, () => s.tasks.get(current.taskID), taskReceipt),
        );
      }
      if (current?.kind !== "unassigned" || current.rootID !== root) {
        throw new HarnessError("params", TASK_MEMBERSHIP_CHANGED);
      }
      const create = { directory, name };
      return writeCommand(
        ctx,
        { name: "tasks.promote", input: { root, create } },
        () =>
          localWrite(
            ctx,
            (tx) => promoteTaskRoot(s.tasks, tx, root, create),
            taskReceipt,
          ),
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
      durable: "tasks.rename",
    },
    params: (p) => ({ id: text(p, "id")!, name: text(p, "name")! }),
    handler: (ctx, p) =>
      writeCommand(
        ctx,
        { name: "tasks.rename", input: p },
        () =>
          localWrite(
            ctx,
            (tx) => s.tasks.rename(p.id, p.name, tx),
            taskReceipt,
          ),
      ),
  });
  rpc.register("tasks.reorder", {
    execution: {
      ...localExecution(
        (p: { directory: string }) => ({ directory: p.directory }),
        tasksReceipt,
      ),
      durable: "tasks.reorder",
    },
    params: (p) => ({
      directory: projectPath(text(p, "directory")!),
      ids: strings(p, "ids"),
    }),
    handler: (ctx, p) =>
      writeCommand(ctx, { name: "tasks.reorder", input: p }, () =>
        localWrite(
          ctx,
          (tx) => s.tasks.reorder(p.directory, p.ids, tx),
          tasksReceipt,
        )),
  });
  rpc.register("tasks.close", {
    execution: {
      ...localResultExecution(
        (id: string) => ({ resource: id }),
        closedReceipt,
        () => null,
      ),
      durable: "tasks.close",
      taskProjection(record) {
        const id = record.scope_resource;
        return id
          ? o.taskProjection([id], o.tasks.get(id)?.sessions ?? [])
          : undefined;
      },
    },
    params: (p) => text(p, "id")!,
    handler: async (ctx, id) => {
      const execution = ctx.execution;
      if (execution?.localCommand) {
        // Native families are held only by the index. Retry a confirmed
        // rollback if a queued membership edit changed the anchor set; never
        // replay an unknown commit or silently omit the newly attached family.
        for (;;) {
          execution.signal.throwIfAborted();
          const anchors = s.tasks.get(id).sessions;
          const members = anchors.length ? o.index.hierarchy.members(id) : [];
          try {
            await execution.localCommand({
              name: "tasks.close",
              input: { id, anchors, members },
            });
            return null;
          } catch (error) {
            if (inboxWriterRejection(error) !== TASK_CLOSE_REFRESH) throw error;
            await execution.wait?.(Promise.resolve());
          }
        }
      }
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
      durable: "tasks.addSession",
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
      return writeCommand(
        ctx,
        { name: "tasks.addSession", input: { id: p.id, root, revision } },
        () =>
          localWrite(
            ctx,
            (tx) => s.tasks.addSession(p.id, root, tx),
            taskReceipt,
          ),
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
      durable: "tasks.removeSession",
    },
    params: member,
    handler: (ctx, p) =>
      writeCommand(
        ctx,
        { name: "tasks.removeSession", input: p },
        () =>
          localWrite(
            ctx,
            (tx) => s.tasks.removeSession(p.id, p.sessionID, tx),
            taskReceipt,
          ),
      ),
  });
  rpc.register("tasks.moveSession", {
    execution: {
      ...preparedLocalExecution(
        (p: TaskMove) => ({ sessionID: p.sessionID, resource: p.id }),
        movedTaskReceipt,
      ),
      ordering: "target",
      durable: "tasks.moveSession",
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
      return writeCommand(
        ctx,
        {
          name: "tasks.moveSession",
          input: { ...p, fromRevision, toRevision },
        },
        () =>
          localWrite(
            ctx,
            (tx) => moveTaskRoot(s.tasks, tx, p, fromRevision, toRevision),
            movedTaskReceipt,
          ),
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
      durable: "tasks.sessions",
    },
    params: (p) => ({ id: text(p, "id")!, sessions: sessions(p) }),
    handler: async (ctx, p) => {
      const revision = taskMembershipRevision(p.id);
      for (const id of p.sessions) await taskDestination(ctx, id);
      const task = editableTask(s.tasks, p.id, revision);
      for (const id of p.sessions) checkTaskRoot(id, task.directory, id, p.id);
      return writeCommand(
        ctx,
        { name: "tasks.sessions", input: { ...p, revision } },
        () =>
          localWrite(
            ctx,
            (tx) => s.tasks.sessions(p.id, p.sessions, tx),
            taskReceipt,
          ),
      );
    },
  });
}
