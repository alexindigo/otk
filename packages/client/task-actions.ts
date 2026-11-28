// SPDX-License-Identifier: LGPL-3.0-only
import type { TaskRecord } from "@otk/protocol";
import type { InboxRpc } from "./inbox.ts";
import type { RequestOptions } from "./requests.ts";
export interface TaskActions {
  create(name: string): Promise<TaskRecord>;
  rename(id: string, name: string): Promise<void>;
  reorder(ids: string[]): Promise<void>;
  close(id: string): Promise<void>;
  add(
    task: Pick<TaskRecord, "id">,
    sessionID: string,
    options?: RequestOptions,
  ): Promise<void>;
  remove(task: Pick<TaskRecord, "id">, sessionID: string): Promise<void>;
}
/** Capture the owning server/project before an asynchronous editor opens. */
export function createTaskActions(
  rpc: InboxRpc,
  directory: string,
): TaskActions {
  return {
    create: (name) =>
      rpc.intents
        ? rpc.intents.run(
          JSON.stringify(["create-task", directory, name]),
          async (group) => {
            const first = await rpc.call(
              "session.create",
              { directory },
              group.options("session", directory),
            );
            return await rpc.call(
              "tasks.create",
              { directory, name, sessions: [first.id] },
              group.options("create", directory),
            );
          },
        )
        : rpc.call("session.create", { directory }).then((first) =>
          rpc.call("tasks.create", { directory, name, sessions: [first.id] })
        ),
    async rename(id, name) {
      await rpc.call("tasks.rename", { id, name }, { owner: id });
    },
    async reorder(ids) {
      await rpc.call("tasks.reorder", { directory, ids });
    },
    async close(id) {
      await rpc.call("tasks.close", { id }, { owner: id });
    },
    async add(task, sessionID, options) {
      await rpc.call("tasks.addSession", {
        id: task.id,
        sessionID,
      }, { ...options, owner: task.id });
    },
    async remove(task, sessionID) {
      await rpc.call("tasks.removeSession", {
        id: task.id,
        sessionID,
      }, { owner: task.id });
    },
  };
}
