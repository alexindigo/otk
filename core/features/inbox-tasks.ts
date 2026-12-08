// SPDX-License-Identifier: LGPL-3.0-only
import {
  isSessionID,
  type TaskDestination,
  type TaskProjectionReceipt,
  type TaskRecord,
  type ViewLease,
} from "@otk/protocol";
import { HarnessError } from "@otk/harness";
import type { RequestRecord, Seen, Tasks } from "@otk/store";
import type { IndexStore } from "../index/store.ts";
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
    const hierarchy = o.index.hierarchy;
    const { identities } = ctx.sessionReads;
    const signal = ctx.execution?.signal ?? ctx.request?.signal;
    const deleted = !!o.index.getMetadata(id)?.deleted;
    const current = hierarchy.node(id);
    if (!deleted && current?.ancestry !== "complete") {
      const ready = identities([id], signal).then((rows) =>
        hierarchy.prepare(
          rows,
          identities,
          signal,
        )
      );
      await (ctx.execution?.wait?.(ready) ?? ready);
    }
    signal?.throwIfAborted();
    return publishedTaskDestination(id);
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
        "Task membership changed or is unavailable",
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

  function taskMembershipEdit(id: string): () => TaskRecord {
    const tasks = s.tasks, before = tasks.get(id);
    const unavailable = () =>
      new HarnessError("params", "The task closed before membership was saved");
    if (before.closed) throw unavailable();
    return () => {
      const task = tasks.get(id);
      if (task.closed || task.closeRevision !== before.closeRevision) {
        throw unavailable();
      }
      return task;
    };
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
    handler: (ctx, id) => taskDestination(ctx, id),
  });
  rpc.register("tasks.select", {
    execution: readExecution((p: { id: string }) => ({ resource: p.id }), true),
    params: (p) => ({
      id: text(p, "id")!,
      preferred: sessionID(p, "preferred", true),
    }),
    handler: async (ctx, { id, preferred }) => {
      const attempted = new Set<string>();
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
        for (const key of keys) {
          if (!key || !opened?.has(key)) continue;
          const destination = publishedTaskDestination(key);
          const member = destination?.hierarchy.membership;
          if (
            destination && !destination.deleted &&
            member?.kind === "assigned" && member.taskID === id
          ) {
            return { task, sessionID: key, destination };
          }
          if (
            !attempted.has(key) && !destination?.deleted &&
            destination?.hierarchy.ancestry !== "complete"
          ) {
            pending = key;
            break;
          }
        }
        if (!pending) return { task };
        attempted.add(pending);
        // Identity reads can race a membership write. Re-read the current
        // task and its ordered members after each await, never a stale pair.
        await taskDestination(ctx, pending);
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
    handler: (ctx, p) =>
      localWrite(ctx, (tx) => {
        if (o.index.hierarchy.node(p.sessionID)?.taskID !== p.id) {
          throw new HarnessError("params", "Session is not in this task");
        }
        const task = s.tasks.reopen(p.id, p.closeRevision, p.sessionID, tx);
        if (p.explicit && !o.index.getMetadata(p.sessionID)?.deleted) {
          s.seen.setOpened(user(), p.sessionID, true, tx);
        }
        return task;
      }, taskReceipt),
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
      return localWrite(
        ctx,
        (tx) => {
          for (const id of p.sessions) checkTaskRoot(id, p.directory);
          return s.tasks.create(p.directory, p.name, p.sessions, tx);
        },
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
      return localWrite(ctx, (tx) => {
        const current = o.index.hierarchy.node(p.sessionID)?.membership;
        if (current?.kind === "assigned") return s.tasks.get(current.taskID);
        if (current?.kind !== "unassigned" || current.rootID !== root) {
          throw new HarnessError("params", "Task membership changed");
        }
        return s.tasks.create(directory, name, [root], tx);
      }, taskReceipt);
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
      localWrite(ctx, (tx) => s.tasks.rename(p.id, p.name, tx), taskReceipt),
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
      localWrite(ctx, (tx) => {
        const owner = user();
        const opened = o.opened.get(owner);
        if (opened?.size) {
          for (const member of o.index.hierarchy.members(id)) {
            if (opened.has(member)) {
              s.seen.setOpened(owner, member, false, tx);
            }
          }
        }
        s.tasks.close(id, tx);
        return { taskID: id, closed: true as const };
      }, closedReceipt);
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
      const current = taskMembershipEdit(p.id);
      const target = await taskDestination(ctx, p.sessionID);
      const root = target?.hierarchy.rootID;
      if (!root || target.deleted) {
        throw new HarnessError(
          "params",
          "Session ancestry is unavailable",
        );
      }
      return localWrite(ctx, (tx) => {
        checkTaskRoot(root, current().directory, p.sessionID, p.id);
        return s.tasks.addSession(p.id, root, tx);
      }, taskReceipt);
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
  type Move = import("@otk/protocol").RpcParams<"tasks.moveSession">;
  rpc.register("tasks.moveSession", {
    execution: {
      ...preparedLocalExecution(
        (p: Move) => ({ sessionID: p.sessionID, resource: p.id }),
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
    params(p): Move {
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
    handler: async (ctx, { id, sessionID, destination }) => {
      const source = taskMembershipEdit(id);
      const target = destination.kind === "task"
        ? taskMembershipEdit(destination.id)
        : undefined;
      await taskDestination(ctx, sessionID);
      return localWrite(ctx, (tx) => {
        const from = source(), to = target?.();
        if (s.tasks.owner(sessionID) !== id) {
          throw new HarnessError("params", "Task membership changed");
        }
        checkTaskRoot(
          sessionID,
          to?.directory ?? from.directory,
          sessionID,
          id,
        );
        if (to?.id === id) return from;
        s.tasks.removeSession(id, sessionID, tx);
        if (to) return s.tasks.addSession(to.id, sessionID, tx);
        if (destination.kind === "new") {
          return s.tasks.create(
            from.directory,
            destination.name,
            [sessionID],
            tx,
          );
        }
        return null;
      }, movedTaskReceipt);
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
      const current = taskMembershipEdit(p.id);
      for (const id of p.sessions) await taskDestination(ctx, id);
      return localWrite(ctx, (tx) => {
        const task = current();
        for (const id of p.sessions) {
          checkTaskRoot(id, task.directory, id, p.id);
        }
        return s.tasks.sessions(p.id, p.sessions, tx);
      }, taskReceipt);
    },
  });
}
