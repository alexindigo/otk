// SPDX-License-Identifier: LGPL-3.0-only
/** One project as the server holds it, for stories about its sessions and
 * tasks: which sessions exist, which task owns them and which are open. It
 * answers the client's reads and writes from that state. A write changes the
 * state at once, but nothing is published until the story says so, so a story
 * decides whether the receipt or the publication reaches the page first. */
import {
  entityKey,
  type EntityState,
  type IndexEntry,
  projectSessionHierarchy,
  type ProjectStatus,
  type RpcParams,
  type SessionHierarchyNode,
  type TaskDestination,
  taskEntityID,
  type TaskProjectionReceipt,
  type TaskRecord,
} from "@otk/protocol";
import { fixturePage } from "../../support/message-pages.ts";
import type { FakeHost, HostCall, HostReply } from "./fake-host.ts";

const GENERATION = "story";

export interface WorkspaceSession {
  id: string;
  parentID?: string;
}

export interface WorkspaceOptions {
  directory: string;
  sessions: readonly WorkspaceSession[];
  /** Task name (also its ID) to its root sessions, in tab order. */
  tasks: Readonly<Record<string, readonly string[]>>;
  /** Sessions already open, oldest first. */
  opened?: readonly string[];
}

export interface Workspace {
  readonly directory: string;
  task(id: string): TaskRecord;
  /** Open sessions, oldest first. */
  opened(): string[];
  /** Create a session and own it by a task. */
  create(session: WorkspaceSession, taskID: string): IndexEntry;
  /** Replace a task's root sessions. */
  assign(taskID: string, sessions: readonly string[]): void;
  setOpened(sessionID: string, opened: boolean): void;
  /** Mark a session as running a native reply, or idle; publish() sends it. */
  setRunning(sessionID: string, running: boolean): void;
  /** Set a helper session's published supervision state and update its task helper roster. */
  setHelperState(
    sessionID: string,
    state: Exclude<ProjectStatus, "dependencies">,
  ): void;
  /** What the server publishes after every welcome. */
  baseline(): void;
  /** Publish everything that changed since the last publication. */
  publish(): void;
  /** The facts of these tasks, as a task write's own receipt carries them. */
  projection(...taskIDs: string[]): TaskProjectionReceipt;
  /** The replies the workspace gives by itself, for scripts that hold them. */
  readonly replies: {
    opened(call: HostCall): HostReply;
    closeTask(call: HostCall): HostReply;
    openTask(call: HostCall): HostReply;
    moveSession(call: HostCall): HostReply;
    /** Creates the session `sessionID` in the asked task, or in a new one. */
    createSession(call: HostCall, sessionID: string): HostReply;
  };
}

/** The last view the client announced: it refuses baselines of older ones. */
export const viewEpoch = (host: FakeHost): number | undefined =>
  host.frames.flatMap(({ frame }) =>
    frame.t === "view"
      ? [frame.epoch]
      : frame.t === "hello" && frame.view
      ? [frame.view.epoch]
      : []
  ).at(-1);

export function workspace(host: FakeHost, o: WorkspaceOptions): Workspace {
  const { directory } = o;
  const rows = new Map<string, IndexEntry>();
  const tasks = new Map<string, TaskRecord>();
  const opened = new Map<string, number>();
  const running = new Set<string>();
  const helperStates = new Map<
    string,
    Exclude<ProjectStatus, "dependencies">
  >();
  let helperEntitiesEnabled = false;
  let opens = 0, revision = 0, indexRevision = 1;
  /** Writes so far: receipts and publications carry them, so the page can
   * tell which of the two is newer. */
  let taskRevision = 0, entityRevision = 0;
  const saveTask = (value: TaskRecord) => {
    tasks.set(value.id, value);
    taskRevision++;
  };
  /** The values last published, by key, to publish only what changed. */
  let published = new Map<string, string>();

  const add = ({ id, parentID }: WorkspaceSession): IndexEntry => {
    const row: IndexEntry = {
      id,
      ...(parentID ? { parentID } : {}),
      directory,
      projectID: "project",
      title: id,
      timeCreated: rows.size + 1,
      timeUpdated: rows.size + 1,
      archived: false,
      status: "idle",
      activityAuthority: "current",
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
      digest: { state: "ready", revision: 1, turns: {} },
    };
    rows.set(id, row);
    host.allowSubscriptions(id);
    return row;
  };
  const setOpened = (id: string, open: boolean) => {
    entityRevision++;
    if (!open) opened.delete(id);
    else if (!opened.has(id)) opened.set(id, ++opens);
  };
  const setRunning = (id: string, active: boolean) => {
    const row = rows.get(id);
    if (!row) throw new Error(`the workspace has no session ${id}`);
    entityRevision++;
    if (active) running.add(id);
    else running.delete(id);
    rows.set(id, { ...row, status: active ? "busy" : "idle" });
  };
  const setHelperState = (
    id: string,
    state: Exclude<ProjectStatus, "dependencies">,
  ) => {
    const row = rows.get(id);
    if (!row) throw new Error(`the workspace has no session ${id}`);
    helperEntitiesEnabled = true;
    entityRevision++;
    if (state === "none") helperStates.delete(id);
    else helperStates.set(id, state);
    if (state === "working") running.add(id);
    else running.delete(id);
    rows.set(id, { ...row, status: state === "working" ? "busy" : "idle" });
  };
  o.sessions.forEach(add);
  Object.entries(o.tasks).forEach(([id, sessions], order) =>
    tasks.set(id, { id, name: id, order, directory, sessions: [...sessions] })
  );
  o.opened?.forEach((id) => setOpened(id, true));

  const task = (id: string): TaskRecord => {
    const found = tasks.get(id);
    if (!found) throw new Error(`the workspace has no task ${id}`);
    return found;
  };
  const hierarchy = () =>
    projectSessionHierarchy([...rows.values()], [...tasks.values()]);
  const entries = () => {
    const nodes = hierarchy();
    return [...rows.values()].map((row) => ({
      ...row,
      hierarchy: nodes.get(row.id),
    }));
  };
  const entity = (id: string): EntityState => {
    const state = helperStates.get(id) ??
      (running.has(id) ? "working" : "none");
    const helper = state === "working"
      ? "running" as const
      : state === "blocked"
      ? "needsYou" as const
      : state === "finished"
      ? "finished" as const
      : undefined;
    return {
      kind: "session",
      id,
      state,
      previous: "none",
      counts: {
        blocked: state === "blocked" ? 1 : 0,
        working: state === "working" ? 1 : 0,
        finished: state === "finished" ? 1 : 0,
        unseen: state === "finished" ? 1 : 0,
      },
      ...(state !== "none"
        ? {
          evidence: {
            ...(helper && rows.get(id)?.parentID ? { helper } : {}),
            work: state === "working",
            ...(state === "working" ? { nativeRun: true as const } : {}),
            permissions: state === "blocked" ? 1 : 0,
            questions: 0,
            descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
          },
        }
        : {}),
      ...(opened.has(id) ? { opened: true, openedAt: opened.get(id) } : {}),
    };
  };
  const taskEntities = (): [string, EntityState][] => {
    if (!helperEntitiesEnabled) return [];
    const nodes = hierarchy();
    return [...tasks.values()].map((item) => {
      const ids = [...rows.values()]
        .filter((row) =>
          !!row.parentID && nodes.get(row.id)?.taskID === item.id &&
          helperStates.has(row.id)
        )
        .map((row) => row.id);
      const runningCount = ids.filter((id) =>
        helperStates.get(id) === "working"
      ).length;
      const blockedCount =
        ids.filter((id) => helperStates.get(id) === "blocked").length;
      const finishedCount =
        ids.filter((id) => helperStates.get(id) === "finished").length;
      const state: Exclude<ProjectStatus, "dependencies"> = blockedCount
        ? "blocked"
        : runningCount
        ? "working"
        : finishedCount
        ? "finished"
        : "none";
      const id = taskEntityID("task", item.id);
      return [
        entityKey("task", id),
        {
          kind: "task",
          id,
          state,
          previous: "none",
          counts: {
            blocked: blockedCount,
            working: runningCount,
            finished: finishedCount,
            unseen: finishedCount,
          },
          helpers: {
            counts: {
              running: runningCount,
              needsYou: blockedCount,
              finished: finishedCount,
            },
            ids,
          },
        } satisfies EntityState,
      ];
    });
  };
  const entities = () =>
    Object.fromEntries([
      ...[...rows.keys()].map((id) => [`session:${id}`, entity(id)] as const),
      ...taskEntities(),
    ]);
  const destination = (id: string): TaskDestination | null => {
    const node = hierarchy().get(id);
    if (!node) return null;
    const owner = node.taskID ? tasks.get(node.taskID) : undefined;
    return { directory, hierarchy: node, ...(owner ? { task: owner } : {}) };
  };
  /** Every published value, under a key that names its kind. */
  const values = (): Map<string, unknown> =>
    new Map<string, unknown>([
      ...entries().map((row) => [`row ${row.id}`, row] as const),
      ...[...tasks.values()].map((item) => [`task ${item.id}`, item] as const),
      ...[...rows.keys()].map((id) => [`entity ${id}`, entity(id)] as const),
      ...taskEntities().map(([key, value]) =>
        [`entity ${key}`, value] as const
      ),
    ]);
  const remember = () => {
    published = new Map(
      [...values()].map(([key, value]) => [key, JSON.stringify(value)]),
    );
  };
  const changed = <T>(kind: string): T[] =>
    [...values()].flatMap(([key, value]) =>
      key.startsWith(`${kind} `) && published.get(key) !== JSON.stringify(value)
        ? [value as T]
        : []
    );
  const sessionOf = (call: HostCall) =>
    (call.params as { sessionID: string }).sessionID;

  const server: Workspace = {
    directory,
    task,
    opened: () => [...opened].sort(([, a], [, b]) => a - b).map(([id]) => id),
    create(session, taskID) {
      const row = add(session);
      server.assign(taskID, [...task(taskID).sessions, session.id]);
      return row;
    },
    assign(taskID, sessions) {
      saveTask({ ...task(taskID), sessions: [...sessions] });
    },
    setOpened,
    setRunning,
    setHelperState,
    baseline() {
      host.push({
        t: "index.snapshot",
        epoch: viewEpoch(host),
        rev: ++indexRevision,
        entries: entries(),
      });
      host.push({
        t: "inbox.snapshot",
        epoch: viewEpoch(host),
        generation: GENERATION,
        revision: ++revision,
        taskRevision,
        entityRevision,
        inbox: {
          projects: [],
          tasks: [...tasks.values()],
          pathTemplates: [],
          seen: {},
          finishes: {},
          entities: entities(),
        },
      });
      remember();
    },
    publish() {
      const sessions = changed<IndexEntry>("row");
      if (sessions.length) {
        host.push({
          t: "index.patch",
          from: indexRevision,
          rev: ++indexRevision,
          ops: sessions.map((entry) => ({ op: "upsert", entry })),
        });
      }
      const ops = [
        ...changed<TaskRecord>("task").map((item) =>
          ({ op: "task.upsert", task: item }) as const
        ),
        ...changed<EntityState>("entity").map((value) =>
          ({ op: "entity.upsert", value }) as const
        ),
      ];
      if (ops.length) {
        host.push({
          t: "inbox.patch",
          generation: GENERATION,
          from: revision,
          revision: revision += ops.length,
          taskRevision,
          entityRevision,
          ops,
        });
      }
      remember();
    },
    projection(...taskIDs) {
      const nodes = hierarchy();
      return {
        inbox: {
          generation: GENERATION,
          revision: taskRevision,
          tasks: taskIDs.map(task),
          entityRevision,
          entities: [],
        },
        index: {
          revision: indexRevision + 1,
          families: [...nodes].flatMap((
            [id, node]: [string, SessionHierarchyNode],
          ) =>
            node.taskID && taskIDs.includes(node.taskID)
              ? [{ id, hierarchy: node }]
              : []
          ),
        },
      };
    },
    replies: {
      opened(call) {
        const { sessionID, opened } = call.params as {
          sessionID: string;
          opened: boolean;
        };
        setOpened(sessionID, opened);
        return { result: opened };
      },
      closeTask(call) {
        const { id } = call.params as { id: string };
        const before = task(id);
        saveTask({
          ...before,
          closed: true,
          closeRevision: (before.closeRevision ?? 0) + 1,
        });
        const nodes = hierarchy();
        for (const key of rows.keys()) {
          if (nodes.get(key)?.taskID === id) setOpened(key, false);
        }
        return { result: null, taskProjection: server.projection(id) };
      },
      openTask(call) {
        const { id, sessionID, explicit } = call.params as {
          id: string;
          sessionID: string;
          explicit?: boolean;
        };
        const { closed: _closed, ...open } = task(id);
        saveTask(open);
        if (explicit) setOpened(sessionID, true);
        return { result: open, taskProjection: server.projection(id) };
      },
      moveSession(call) {
        const { id, sessionID, destination } = call.params as RpcParams<
          "tasks.moveSession"
        >;
        if (destination.kind !== "task") {
          throw new Error(`the workspace cannot move to ${destination.kind}`);
        }
        server.assign(
          id,
          task(id).sessions.filter((root) => root !== sessionID),
        );
        server.assign(destination.id, [
          ...task(destination.id).sessions,
          sessionID,
        ]);
        return {
          result: task(destination.id),
          taskProjection: server.projection(id, destination.id),
        };
      },
      createSession(call, sessionID) {
        const params = call.params as RpcParams<"tasks.createSession">;
        const taskID = "taskID" in params ? params.taskID : params.name!;
        if (!tasks.has(taskID)) {
          saveTask({
            id: taskID,
            name: taskID,
            order: tasks.size,
            directory,
            sessions: [],
          });
        }
        const { id, title, projectID, archived } = server.create(
          { id: sessionID },
          taskID,
        );
        return {
          result: {
            task: task(taskID),
            session: {
              id,
              directory,
              title,
              projectID,
              archived,
              time: { created: 1, updated: 1 },
            },
          },
          taskProjection: server.projection(taskID),
        };
      },
    },
  };

  host
    .otherwise("session.messages", {
      reply: (call) => ({
        result: fixturePage(sessionOf(call), [], undefined, undefined, {
          epoch: GENERATION,
          seq: 0,
        }),
      }),
    })
    .otherwise("tasks.destination", {
      reply: (call) => ({ result: destination(sessionOf(call)) }),
    })
    .otherwise("tasks.select", {
      reply: (call) => {
        const { id, preferred } = call.params as {
          id: string;
          preferred?: string;
        };
        const found = tasks.get(id);
        if (!found || found.closed) return { result: null };
        const nodes = hierarchy();
        const sessionID = [preferred, ...found.sessions, ...nodes.keys()].find(
          (key) =>
            key !== undefined && opened.has(key) &&
            nodes.get(key)?.taskID === id,
        );
        return {
          result: {
            task: found,
            ...(sessionID
              ? { sessionID, destination: destination(sessionID) }
              : {}),
          },
        };
      },
    })
    .otherwise("tasks.list", {
      reply: () => ({ result: [...tasks.values()] }),
    })
    .otherwise("sessions.opened", {
      reply: (call) => server.replies.opened(call),
    })
    .otherwise("storage.reconcile", {
      reply: (call) => ({
        result: (call.params as { probes: unknown[] }).probes.map(() => ({
          state: "current",
        })),
      }),
    })
    // Bookkeeping no story asserts.
    .otherwise("layout.location", { reply: { result: {} } })
    .otherwise("projects.visit", { reply: { result: null } })
    .otherwise("sessions.seen", { reply: { result: 0 } });
  return server;
}
