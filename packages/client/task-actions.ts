// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DiscoveredRoot,
  RpcParams,
  RpcResult,
  SessionStructure,
  TaskRecord,
} from "@otk/protocol";
import { discoveredRoot } from "@otk/protocol";
import type { InboxRpc } from "./inbox.ts";
import type { RequestOptions } from "./requests.ts";
import { createState, type StateFactory } from "./state.ts";
import {
  admittedIntent,
  advanceIntent,
  type HeldIntent,
  type IntentFlight,
  intentWriteThrough,
  publishIntent,
} from "./publish-intent.ts";
import type { SidecarConnection } from "./connection.ts";
import type { InboxTab } from "./tabs.ts";

type TaskMutation =
  | "tasks.createSession"
  | "tasks.rename"
  | "tasks.reorder"
  | "tasks.close"
  | "tasks.moveSession"
  | "tasks.addSession"
  | "tasks.removeSession"
  | "tasks.promote";
type TaskChoice = {
  [M in TaskMutation]: { method: M; params: RpcParams<M>; directory?: string };
}[TaskMutation];
type TaskFlight = HeldIntent<TaskChoice> & {
  running?: true;
  done?: PromiseWithResolvers<unknown>;
};
const taskMethods = new Set<TaskMutation>([
  "tasks.createSession",
  "tasks.rename",
  "tasks.reorder",
  "tasks.close",
  "tasks.moveSession",
  "tasks.addSession",
  "tasks.removeSession",
  "tasks.promote",
]);

function decodeTaskChoice(value: unknown): TaskChoice {
  const input = value as TaskChoice;
  if (
    !input || !taskMethods.has(input.method) || !input.params ||
    typeof input.params !== "object"
  ) {
    throw new TypeError("Invalid task intent");
  }
  return input;
}

interface TaskIntents {
  restore(): void;
  choices(): HeldIntent<TaskChoice>[];
  unsettled(sessionID: string): boolean;
  mutate<M extends TaskMutation>(
    method: M,
    params: RpcParams<M>,
    owner?: string,
    directory?: string,
  ): Promise<RpcResult<M>>;
}

/** The connection's task writer owns admission independently of any tab or picker. */
export function createTaskIntents(o: {
  connection(): SidecarConnection;
  factory?: StateFactory;
  failed?(cause: unknown): void;
}): TaskIntents {
  const pending = new Map<string, IntentFlight<TaskFlight>>();
  const state = (o.factory ?? createState)({ revision: 0 });
  let identity: string | undefined;
  let storage: ReturnType<typeof intentWriteThrough<TaskChoice>> | undefined;
  const changed = () => state.update((state) => state.revision++);
  const remember = () => storage?.save(pending);
  function restore() {
    if (typeof document === "undefined") return;
    const connection = o.connection();
    const { principal } = connection, { clientID } = connection.requests;
    if (!principal) return;
    const next = JSON.stringify([connection.base.href, principal, clientID]);
    if (next === identity) return;
    if (identity) pending.clear();
    identity = next;
    storage = intentWriteThrough({
      scope: [connection.base.href, "task-actions"],
      principal,
      clientID,
      decode: decodeTaskChoice,
      check: connection.requests,
      identify: ({ method }) => ({ method }),
    });
    try {
      const journal = storage;
      journal.restore((id, pair) => {
        if (storage !== journal || pending.has(id)) return false;
        pending.set(id, pair);
        return true;
      }, () => {
        if (storage !== journal) return;
        try {
          remember();
        } catch (cause) {
          o.failed?.(cause);
        }
        changed();
        pump();
      });
    } catch (cause) {
      o.failed?.(cause);
    }
    changed();
  }
  function finish(key: string, pair: IntentFlight<TaskFlight>) {
    if (!advanceIntent(pending, key, pair, (_key, next) => next)) return;
    try {
      remember();
    } catch (cause) {
      o.failed?.(cause);
    }
    changed();
    pump();
  }
  function pump() {
    for (const [key, pair] of pending) {
      const flight = pair.flight;
      if (flight.running) continue;
      flight.running = true;
      const { method, params } = flight.value;
      void Promise.resolve().then(() =>
        o.connection().rpc.call(method, params, {
          ...(storage && admittedIntent(flight, remember)),
          owner: key,
        })
      ).then((value) => {
        finish(key, pair);
        flight.done?.resolve(value);
      }, (cause) => {
        finish(key, pair);
        if (flight.done) flight.done.reject(cause);
        else o.failed?.(cause);
      });
    }
  }
  return {
    restore() {
      restore();
      pump();
    },
    choices() {
      void state.state.revision;
      return [...pending.values()].map(({ flight, queued }) =>
        queued ?? flight
      );
    },
    unsettled(sessionID: string): boolean {
      void state.state.revision;
      return [...pending.values()].some(({ flight, queued }) => {
        const { params } = (queued ?? flight).value;
        return "sessionID" in params && params.sessionID === sessionID;
      });
    },
    mutate<M extends TaskMutation>(
      method: M,
      params: RpcParams<M>,
      owner?: string,
      directory?: string,
    ): Promise<RpcResult<M>> {
      restore();
      const intent = o.connection().rpc.intent();
      const key = owner ?? intent.key;
      const before = pending.get(key);
      if (method === "tasks.close" && before?.flight.value.method === method) {
        return (before.flight.done ??= Promise.withResolvers())
          .promise as Promise<RpcResult<M>>;
      }
      const done = Promise.withResolvers<unknown>();
      const queued = before?.queued;
      try {
        publishIntent(pending, [[key, {
          value: { method, params, directory } as TaskChoice,
          intent,
          done,
        }]], {
          admit: (_key, choice) => choice,
          remember,
          publish: changed,
          pump,
        });
        queued?.done?.reject(
          new DOMException(
            "Another task choice replaced this one",
            "AbortError",
          ),
        );
      } catch (cause) {
        if (before) pending.set(key, { flight: before.flight, queued });
        else pending.delete(key);
        done.reject(cause);
      }
      return done.promise as Promise<RpcResult<M>>;
    },
  };
}

export function taskPendingPreview(
  choices: readonly HeldIntent<TaskChoice>[],
  directory: string,
  hasTask: (id: string) => boolean = () => false,
) {
  const created: TaskRecord[] = [];
  const working = new Set<string>();
  const names = new Map<string, string>();
  for (const { value, intent } of choices) {
    switch (value.method) {
      case "tasks.createSession":
        if ("taskID" in value.params) working.add(value.params.taskID);
        else if (value.params.directory === directory) {
          created.push({
            id: `pending:${intent.key}`,
            directory,
            name: value.params.name ?? "New task",
            sessions: [],
            order: Infinity,
          });
        }
        break;
      case "tasks.rename":
        names.set(value.params.id, value.params.name);
        working.add(value.params.id);
        break;
      case "tasks.close":
      case "tasks.addSession":
      case "tasks.removeSession":
        working.add(value.params.id);
        break;
      case "tasks.reorder":
        break;
      case "tasks.moveSession":
        working.add(value.params.id);
        if (value.params.destination.kind === "task") {
          working.add(value.params.destination.id);
        }
        if (
          value.params.destination.kind === "new" && hasTask(value.params.id)
        ) {
          created.push({
            id: `pending:${intent.key}`,
            directory,
            order: Infinity,
            name: value.params.destination.name,
            sessions: [value.params.sessionID],
          });
        }
        break;
      case "tasks.promote":
        if (value.directory === directory) {
          created.push({
            id: `pending:${intent.key}`,
            directory,
            order: Infinity,
            name: value.params.name ?? "New task",
            sessions: [value.params.sessionID],
          });
        }
        break;
    }
  }
  return { created, working, names };
}

/** Paint proposed membership on the retained presentation inputs only. Route
 * resolution and successful writes still consume Inbox and Index authority. */
export function previewTaskMembership(
  choices: readonly HeldIntent<TaskChoice>[],
  entries: ReadonlyMap<string, SessionStructure>,
  tasks: readonly TaskRecord[],
  roster: ReadonlyMap<string, DiscoveredRoot>,
) {
  const pending = new Set<string>();
  const rows = new Map(entries),
    records = new Map(tasks.map((task) => [task.id, task]));
  const requested = new Map(roster);
  for (const { value, intent } of choices) {
    if (
      value.method !== "tasks.moveSession" &&
      value.method !== "tasks.addSession" && value.method !== "tasks.promote"
    ) continue;
    const root = rows.get(value.params.sessionID);
    if (!root || root.hierarchy?.rootID !== root.id) continue;
    const destination = value.method === "tasks.moveSession"
      ? value.params.destination
      : value.method === "tasks.addSession"
      ? { kind: "task" as const, id: value.params.id }
      : { kind: "new" as const, name: value.params.name ?? root.title };
    const source = root.hierarchy.taskID && records.get(root.hierarchy.taskID);
    const target = destination.kind === "task"
      ? records.get(destination.id)
      : destination.kind === "new"
      ? {
        id: `pending:${intent.key}`,
        directory: source ? source.directory : root.directory,
        name: destination.name,
        order: Infinity,
        sessions: [],
      }
      : undefined;
    if (destination.kind === "task" && !target) continue;
    if (source) {
      records.set(source.id, {
        ...source,
        sessions: source.sessions.filter((id) => id !== root.id),
      });
    }
    if (target) {
      records.set(target.id, {
        ...target,
        sessions: [...new Set([...target.sessions, root.id])],
      });
    }
    if (target) requested.delete(root.id);
    else {requested.set(
        root.id,
        discoveredRoot({ ...root, timeUpdated: root.timeCreated }),
      );}
    for (const [id, entry] of rows) {
      const hierarchy = entry.hierarchy;
      if (hierarchy?.rootID !== root.id) continue;
      pending.add(id);
      rows.set(id, {
        ...entry,
        hierarchy: {
          ...hierarchy,
          taskID: target?.id,
          taskTitle: target?.name,
          taskDirectory: target?.directory,
          membership: target
            ? {
              kind: "assigned",
              rootID: root.id,
              taskID: target.id,
              taskDirectory: target.directory,
            }
            : { kind: "unassigned", rootID: root.id },
        },
      });
    }
  }
  return pending.size
    ? {
      entries: rows,
      tasks: [...records.values()],
      roster: requested,
      pending,
    }
    : undefined;
}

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
  tabs?(
    rows: readonly Extract<InboxTab, { kind: "task" }>[],
  ): readonly (Extract<InboxTab, { kind: "task" }> & {
    unsettled?: boolean;
    placeholder?: boolean;
  })[];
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
  intents?: ReturnType<typeof createTaskIntents>,
): TaskActions {
  const write = <M extends TaskMutation>(
    method: M,
    params: RpcParams<M>,
    owner?: string,
    options?: RequestOptions,
  ) =>
    intents && !options
      ? intents.mutate(method, params, owner, directory)
      : rpc.call(method, params, { ...options, owner });
  return {
    tabs: intents && ((rows) => {
      const preview = taskPendingPreview(
        intents.choices(),
        directory,
        (id) => rows.some((row) => row.id === id),
      );
      return [
        ...rows.map((row) =>
          preview.working.has(row.id)
            ? {
              ...row,
              unsettled: true,
              title: preview.names.get(row.id) ?? row.title,
            }
            : row
        ),
        ...preview.created.map((task) => ({
          id: task.id,
          kind: "task" as const,
          task,
          title: task.name,
          sessions: [],
          status: "none" as const,
          lamp: { state: "none" as const },
          unsettled: true,
          placeholder: true,
        })),
      ];
    }),
    create: async (name) =>
      (await write("tasks.createSession", { directory, name })).task,
    async rename(id, name) {
      await write("tasks.rename", { id, name }, id);
    },
    async reorder(ids) {
      await write("tasks.reorder", { directory, ids }, directory);
    },
    async close(id) {
      await write("tasks.close", { id }, id);
    },
    async add(task, sessionID, options) {
      await write(
        "tasks.addSession",
        {
          id: task.id,
          sessionID,
        },
        sessionID,
        options,
      );
    },
    addToTask: (sessionID, id) =>
      write("tasks.addSession", { id, sessionID }, sessionID),
    addToNewTask: (sessionID, name) =>
      write("tasks.promote", { sessionID, name }, sessionID),
    move: (params) => write("tasks.moveSession", params, params.sessionID),
    async remove(task, sessionID) {
      await write("tasks.removeSession", {
        id: task.id,
        sessionID,
      }, sessionID);
    },
  };
}
