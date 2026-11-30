// SPDX-License-Identifier: LGPL-3.0-only
import type { RpcParams, TaskRecord } from "@otk/protocol";
import type { InboxRpc } from "./inbox.ts";
import type { RequestOptions } from "./requests.ts";
import { createState, type StateFactory } from "./state.ts";

export function createTaskPickerIntent<T>(
  factory: StateFactory = createState,
): {
  state: Readonly<{ target?: T; source?: string }>;
  open(target: T, source?: string): void;
  close(): void;
} {
  const store = factory<{ target?: T; source?: string }>({});
  return {
    state: store.state,
    open(target: T, source?: string) {
      store.update((state) => {
        state.target = target;
        state.source = source;
      });
    },
    close() {
      store.update((state) => {
        delete state.target;
        delete state.source;
      });
    },
  };
}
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
  addToTask(sessionID: string, taskID: string): Promise<TaskRecord>;
  addToNewTask(sessionID: string, name: string): Promise<TaskRecord>;
  move(params: RpcParams<"tasks.moveSession">): Promise<TaskRecord | null>;
  remove(task: Pick<TaskRecord, "id">, sessionID: string): Promise<void>;
}
/** Capture the owning server/project before an asynchronous editor opens. */
export function createTaskActions(
  rpc: InboxRpc,
  directory: string,
): TaskActions {
  return {
    create: async (name) =>
      (await rpc.call("tasks.createSession", { directory, name })).task,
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
    addToTask: (sessionID, id) =>
      rpc.call("tasks.addSession", { id, sessionID }, { owner: id }),
    addToNewTask: (sessionID, name) =>
      rpc.call("tasks.promote", { sessionID, name }, { owner: sessionID }),
    move: (params) =>
      rpc.call("tasks.moveSession", params, { owner: params.id }),
    async remove(task, sessionID) {
      await rpc.call("tasks.removeSession", {
        id: task.id,
        sessionID,
      }, { owner: task.id });
    },
  };
}
