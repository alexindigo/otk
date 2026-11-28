// SPDX-License-Identifier: LGPL-3.0-only
import type {
  InboxSnapshot,
  IndexEntry,
  IndexMetadata,
  SessionListRow,
  TaskRecord,
} from "@otk/protocol";
import {
  entityKey,
  entityRetainsVisibility,
  legacyUnassignedRoot,
  type SessionHierarchyNode,
  taskEntityID,
} from "@otk/protocol";
import type { InboxStatus, OperationAttention } from "./inbox.ts";
import {
  createEntityStateStore,
  type EntityStateStore,
  lamp,
} from "./entity-state.ts";
import { createStableOrder } from "./stable-order.ts";
import { sessionTitle } from "./session-title.ts";
import { createState, type StateFactory } from "./state.ts";
import type { RequestOptions } from "./requests.ts";
import {
  buildTrail,
  type TrailCrumb,
  type TrailModel,
} from "./task-breadcrumbs.ts";
import { publishedTaskGroups, type TabGroups } from "./tab-groups.ts";
export type TabSelection = { kind: "task"; id: TaskRecord["id"] } | {
  /** Only supplied by the owner's explicit unassigned policy. */
  kind: "legacy";
  id: string;
};
interface TabRow {
  dependencies?: number;
  id: string;
  title: string;
  sessions: string[];
  preview: boolean;
  status: InboxStatus;
}
export type InboxTab =
  & TabRow
  & (
    | { kind: "task"; task: TaskRecord }
    | { kind: "phantom" }
  );
export interface TabInput {
  /** Invalidation identity for source-free handles from the project projection. */
  version?: number;
  /** Source availability for standalone snapshots. Live callers borrow the
   * entity replica's freshness; native work inventory also uses this hint. */
  connected?: boolean;
  directory: string;
  /** Resolved checkout membership supplied by the shared project owner. */
  directories?: readonly string[];
  entries: readonly (IndexMetadata & OperationAttention)[];
  /** Borrowed cross-project ancestor context, never another metadata store. */
  context?: readonly (IndexMetadata & OperationAttention)[];
  /** Deprecated standalone input, not a membership preference. */
  followParent?: boolean;
  taskActivity?: Readonly<Record<string, InboxStatus>>;
  entities?: EntityStateStore;
  inbox: InboxSnapshot;
}
/** Promotion needs identity and naming metadata, not a replicated status row. */
export type TabSession = Pick<
  IndexEntry,
  "id" | "directory" | "title" | "parentID"
>;
export interface TabSources {
  /** Read owner-current inputs at invocation, independently of view effects. */
  input(): TabInput;
  /** Resolve a session not yet present in the streamed index. */
  session(sessionID: string): Promise<TabSession>;
}
export interface TabState {
  selected?: TabSelection;
  preview?: string;
  sessionID?: string;
  revision: number;
}
export interface ClientTabs {
  trail(): TrailModel;
  state: TabState;
  entities(): EntityStateStore;
  tabEntityKey(tab: Pick<InboxTab, "id" | "kind">): string;
  subscribe(listener: (state: TabState) => void): () => void;
  tabs(): InboxTab[];
  /** Naming for the selected task/phantom, independent of the tab population. */
  selectedTitle(): string | undefined;
  tasks(): readonly TaskRecord[];
  orderRows(rows: readonly SessionListRow[]): SessionListRow[];
  /** Pointer, keyboard and portalled interactions share this ordering lifetime. */
  holdOrder(): () => void;
  crumbs(): TrailCrumb[];
  /** Open-session identity and known ancestor links, independent of activity. */
  path(): TrailCrumb[];
  /** Compatibility view of the trail's off-path working/blocked helpers. */
  entry(id: string): (IndexMetadata & OperationAttention) | undefined;
  taskFor(id: string): TaskRecord | undefined;
  /** The owning task's title, including an unnamed (phantom) task. */
  taskTitleFor(id: string): string | undefined;
  /** The same session membership used by this tab's supervision lamp. */
  belongsToTab(tabID: string, sessionID: string): boolean;
  rememberedFor(taskID: string): string | undefined;
  sessionFor(taskID: string): string | undefined;
  update(input: TabInput): void;
  /** Join canonical publication; false if the owner or this borrower retires. */
  taskReady(id: string, signal?: AbortSignal): Promise<boolean>;
  select(selection: TabSelection, destination?: "task-home"): void;
  observeSelection(sessionID: string, taskMember?: true): void;
  close(sessionID: string): void;
  /** Persist membership without taking over the currently selected view. */
  ensureTask(sessionID: string, options?: RequestOptions): Promise<TaskRecord>;
  pin(sessionID: string, options?: RequestOptions): Promise<TaskRecord>;
  rename<T>(
    sessionID: string,
    title: string,
    action: () => Promise<T>,
    options?: RequestOptions,
  ): Promise<T>;
  stop(): void;
}
/** The current idle/seen phantom is retained until selection moves elsewhere. */
export function createTabs(
  promote: (
    session: TabSession,
    options?: RequestOptions,
  ) => Promise<TaskRecord>,
  factory: StateFactory = createState,
  sources?: TabSources,
): ClientTabs {
  const store = factory<TabState>({ revision: 0 });
  const promotions = new Map<string, Promise<TaskRecord>>();
  const remembered = new Map<string, { id: string; closeRevision?: number }>();
  let selectionOrigin: "assigned" | "legacy" | undefined;
  const taskWaiters = new Map<string, Set<(ready: boolean) => void>>();
  let selectionRevision = 0, stopped = false;
  let input: TabInput = {
    directory: "",
    entries: [],
    inbox: {
      projects: [],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
    },
  };
  const belongs = (directory: string) =>
    (input.directories ?? [input.directory]).includes(directory);
  let standaloneSnapshot: InboxSnapshot["entities"];
  const standalone = createEntityStateStore({
    read: () => standaloneSnapshot,
    factory,
  });
  const entities = () => input.entities ?? standalone;
  const groupKey = (id: string, kind: "task" | "session") =>
    entityKey(
      "task",
      taskEntityID(kind, id),
    );
  const refresh = () => {
    if (stopped) throw new Error("Project tabs are stopped");
    if (sources) model.update(sources.input());
  };
  type Entry = IndexMetadata & OperationAttention;
  let byID = new Map<string, Entry>(), taskByID = new Map<string, TaskRecord>();
  let nodes: ReadonlyMap<string, SessionHierarchyNode> = new Map();
  let partition: TabGroups | undefined;
  let mandatory = new Set<string>();
  let tasks: TaskRecord[] = [];
  let derived: TabInput | undefined;
  let derivedEntities = -1;
  let cachedTabs: InboxTab[] | undefined, cachedSelection = "";
  const ordering = createStableOrder<InboxTab>(() => {
    cachedTabs = undefined;
    store.update((s) => s.revision++);
  });
  let cachedTrail: TrailModel = {
      crumbs: [],
      path: [],
    },
    crumbTabs: InboxTab[] | undefined,
    crumbID: string | undefined;
  const prepare = () => {
    const revision = entities().revision;
    if (derived === input && derivedEntities === revision) return;
    derived = input;
    derivedEntities = revision;
    const context = input.context ?? input.entries;
    nodes = new Map(
      context.flatMap((row) => row.hierarchy ? [[row.id, row.hierarchy]] : []),
    );
    tasks = input.inbox.tasks.filter((t) => belongs(t.directory));
    byID = new Map(context.map((e) => [e.id, e]));
    taskByID = new Map(tasks.map((t) => [t.id, t]));
    partition = undefined;
    mandatory = new Set(
      context.filter((entry) =>
        !entry.deleted &&
        (nodes.get(entry.id)?.mandatory ||
          !entities().isStale && entityRetainsVisibility(
              entities().get(entityKey("session", entry.id)),
            ))
      ).map((entry) => entry.id),
    );
    cachedTabs = undefined;
  };
  const grouping = () => {
    prepare();
    return partition ??= publishedTaskGroups([...byID.values()], tasks, nodes);
  };
  function tabs(): InboxTab[] {
    // Inputs are not owned by the state factory; expose their invalidation too.
    void store.state.revision;
    // These are live resource getters, not cheap fields. Borrow one coherent
    // snapshot before walking the population or ancestry.
    const groups = grouping();
    const selection = JSON.stringify([
      store.state.selected?.kind,
      store.state.selected?.id,
      store.state.preview,
      store.state.sessionID,
      selectionOrigin,
    ]);
    if (cachedTabs && selection === cachedSelection) return cachedTabs;
    cachedSelection = selection;
    // Saved tasks and mandatory phantoms borrow the same disjoint partition.
    const result: InboxTab[] = tasks.filter((task) =>
      !task.closed &&
      groups.groups.some((group) =>
        group.kind === "task" && group.id === task.id && group.launchable
      )
    ).map((task) => ({
      kind: "task",
      task,
      id: task.id,
      title: task.name,
      sessions: [
        ...groups.groups.find((group) =>
          group.kind === "task" && group.id === task.id
        )!.roots,
      ],
      preview: false,
      status: lamp(entities(), groupKey(task.id, "task")),
      dependencies: entities().isStale
        ? undefined
        : entities().get(groupKey(task.id, "task"))?.dependencies,
    }));
    for (const owner of groups.groups) {
      if (owner.kind !== "session") continue;
      if (
        selectionOrigin === "assigned" && store.state.sessionID &&
        owner.members.includes(store.state.sessionID)
      ) continue;
      const entry = byID.get(owner.id);
      if (!entry) continue;
      if (
        !belongs(entry.directory) &&
        !owner.members.some((id) =>
          id === store.state.sessionID || mandatory.has(id) &&
            belongs(byID.get(id)?.directory ?? "")
        )
      ) continue;
      const status = lamp(entities(), groupKey(owner.id, "session"));
      if (
        status !== "none" || owner.members.some((id) => mandatory.has(id)) ||
        store.state.preview === entry.id ||
        (store.state.selected?.kind === "legacy" &&
          store.state.selected.id === entry.id)
      ) {
        result.push({
          kind: "phantom",
          id: entry.id,
          title: entry.title,
          sessions: [entry.id],
          preview: store.state.preview === entry.id,
          status,
          dependencies: entities().isStale
            ? undefined
            : entities().get(groupKey(owner.id, "session"))?.dependencies,
        });
      }
    }
    return cachedTabs = ordering.order(
      result,
      (tab) => ({
        position: taskByID.get(tab.id)?.order,
        created: tab.kind === "phantom"
          ? byID.get(tab.id)?.timeCreated
          : undefined,
      }),
    );
  }
  const lookup = (id: string) => {
    prepare();
    return byID.get(id);
  };
  const rootFor = (id: string) => {
    return grouping().owners.get(id)?.id;
  };
  const taskFor = (id: string) => {
    const owner = grouping().owners.get(id);
    return owner?.kind === "task" ? taskByID.get(owner.id) : undefined;
  };
  const contains = (task: TaskRecord, id: string) =>
    taskFor(id)?.id === task.id;
  const remember = (task: TaskRecord, id: string) => {
    if (!task.closed) {
      remembered.set(task.id, { id, closeRevision: task.closeRevision });
    }
  };
  const rememberedFor = (taskID: string): string | undefined => {
    prepare();
    const task = taskByID.get(taskID), saved = remembered.get(taskID);
    if (
      !task || task.closed || !saved ||
      saved.closeRevision !== task.closeRevision
    ) return;
    return contains(task, saved.id) ? saved.id : undefined;
  };
  function sessionFor(taskID: string): string | undefined {
    const groups = grouping();
    const task = taskByID.get(taskID);
    if (task?.closed) return undefined;
    const saved = rememberedFor(taskID);
    if (saved) return saved;
    const group = groups.groups.find((group) =>
      group.kind === "task" && group.id === taskID
    );
    return task?.reopenSession && contains(task, task.reopenSession)
      ? task.reopenSession
      : group?.roots[0];
  }
  function persist(
    sessionID: string,
    options?: RequestOptions,
    named?: TabSession,
    ready?: Promise<unknown>,
  ): Promise<TaskRecord> {
    const owner = taskFor(sessionID);
    if (owner) return Promise.resolve(owner);
    const node = nodes.get(sessionID)?.membership;
    const root = legacyUnassignedRoot(node);
    if (root && root !== sessionID) return persist(root, options);
    const directories = input.directories ?? [input.directory];
    const entry = named ??
      input.entries.find((e) => e.id === sessionID && belongs(e.directory));
    if (!promotions.has(sessionID)) {
      // One reservation owns persistence and rename, independently of index or
      // inbox publication. Rename supplies its captured name and native result.
      const pending = Promise.resolve().then(async () => {
        if (ready) await ready;
        const session = entry ?? await sources?.session(sessionID);
        if (stopped) throw new Error("Project tabs are stopped");
        if (
          session?.id !== sessionID || !directories.includes(session.directory)
        ) {
          throw new Error("Unknown project session");
        }
        if (session.parentID) {
          throw new Error("Task ancestry is not available yet");
        }
        return await promote(session, options);
      });
      promotions.set(sessionID, pending);
      void pending.catch(() => {
        if (promotions.get(sessionID) === pending) promotions.delete(sessionID);
      });
    }
    return promotions.get(sessionID)!;
  }
  const model: ClientTabs = {
    state: store.state,
    entities,
    tabEntityKey: (tab) =>
      groupKey(tab.id, tab.kind === "task" ? "task" : "session"),
    subscribe: store.subscribe,
    tabs,
    selectedTitle() {
      void store.state.revision;
      prepare();
      const selected = store.state.selected;
      return selected?.kind === "task"
        ? taskByID.get(selected.id)?.name
        : selected
        ? byID.get(selected.id)?.title
        : undefined;
    },
    tasks() {
      void store.state.revision;
      prepare();
      return [...tasks].sort((a, b) => a.order - b.order);
    },
    holdOrder() {
      tabs();
      return ordering.hold();
    },
    orderRows(rows) {
      void store.state.revision;
      return ordering.sequence("sessions", rows, (row) => row.key);
    },
    entry(id) {
      void store.state.revision;
      return lookup(id);
    },
    taskFor,
    taskTitleFor(id) {
      const owner = grouping().owners.get(id);
      if (owner?.kind === "task") return taskByID.get(owner.id)?.name;
      const published = byID.get(id)?.hierarchy;
      if (
        published?.taskTitle !== undefined
      ) {
        return published.taskTitle;
      }
      if (!owner) return undefined;
      return sessionTitle(owner.id, byID.get(owner.id)?.title);
    },
    belongsToTab(tabID, sessionID) {
      void store.state.revision;
      return grouping().owners.get(sessionID)?.id === tabID;
    },
    crumbs() {
      const rows = tabs(), id = store.state.selected?.id;
      const replica = entities();
      const key =
        `${id}/${store.state.sessionID}/${replica.revision}/${replica.isStale}`;
      if (rows === crumbTabs && key === crumbID) return cachedTrail.crumbs;
      crumbTabs = rows;
      crumbID = key;
      const group = grouping().groups.find((group) =>
        group.id === id &&
        group.kind ===
          (store.state.selected?.kind === "legacy" ? "session" : "task")
      );
      cachedTrail = buildTrail(group, byID, replica, store.state.sessionID);
      return cachedTrail.crumbs;
    },
    trail() {
      this.crumbs();
      return cachedTrail;
    },
    path() {
      this.crumbs();
      return cachedTrail.path;
    },
    rememberedFor,
    sessionFor,
    update(next: TabInput): void {
      if (stopped) return;
      if (next.version !== undefined && input === next) return;
      const changedProject = next.directory !== input.directory;
      if (changedProject) ordering.reset();
      input = next;
      if (!input.entities) {
        standaloneSnapshot = input.inbox.entities;
        standalone.stale(input.connected === false);
        standalone.observe("all", "historical");
      }
      derived = undefined;
      prepare();
      if (changedProject) selectionRevision++;
      for (const task of input.inbox.tasks) {
        for (const id of task.sessions) promotions.delete(id);
      }
      store.update((draft) => {
        draft.revision++;
        for (const task of tasks) if (task.closed) remembered.delete(task.id);
        if (changedProject) {
          selectionOrigin = undefined;
          delete draft.selected;
          delete draft.preview;
          delete draft.sessionID;
        }
        if (
          draft.selected?.kind === "task" &&
          !input.inbox.tasks.some((t) =>
            t.id === draft.selected!.id &&
            tasks.some((task) => task.id === t.id && !task.closed)
          )
        ) delete draft.selected;
        // Metadata arrival and user preview use the same current family owner.
        // Keep the viewed identity when grouping/topology changes underneath it.
        const id = draft.sessionID;
        if (
          id &&
          byID.has(id)
        ) {
          const task = taskFor(id);
          const root = rootFor(id);
          const legacy = !task && selectionOrigin !== "assigned" &&
            legacyUnassignedRoot(nodes.get(id)?.membership);
          draft.selected = root && !task?.closed && (task || legacy)
            ? {
              kind: task ? "task" : "legacy",
              id: root,
            }
            : undefined;
          if (task) {
            selectionOrigin = "assigned";
            remember(task, id);
            delete draft.preview;
          } else if (root && legacy && selectionOrigin === undefined) {
            selectionOrigin = "legacy";
            draft.preview = root;
          } else if (draft.preview) draft.preview = root;
        }
        if (
          draft.selected?.kind === "legacy" &&
          !byID.has(draft.selected!.id)
        ) delete draft.selected;
        if (
          draft.preview &&
          !byID.has(draft.preview)
        ) delete draft.preview;
      });
      for (const [id, waiters] of taskWaiters) {
        if (!changedProject && !taskByID.has(id)) continue;
        taskWaiters.delete(id);
        for (const resolve of waiters) resolve(!changedProject);
      }
    },
    taskReady(id, signal) {
      if (stopped || signal?.aborted) return Promise.resolve(false);
      refresh();
      prepare();
      if (signal?.aborted) return Promise.resolve(false);
      if (taskByID.has(id)) return Promise.resolve(true);
      return new Promise((resolve) => {
        let waiters = taskWaiters.get(id);
        if (!waiters) taskWaiters.set(id, waiters = new Set());
        const owned = waiters;
        const finish = (ready: boolean) => {
          signal?.removeEventListener("abort", cancel);
          owned.delete(finish);
          if (!owned.size && taskWaiters.get(id) === owned) {
            taskWaiters.delete(id);
          }
          resolve(ready);
        };
        const cancel = () => finish(false);
        owned.add(finish);
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) cancel();
      });
    },
    select(selection: TabSelection, destination?: "task-home"): void {
      refresh();
      if (
        !tabs().some((tab) =>
          tab.id === selection.id &&
          (selection.kind === "task"
            ? tab.kind === "task"
            : tab.kind === "phantom")
        ) || selection.kind === "task" && !taskByID.has(selection.id)
      ) throw new Error("Unknown tab");
      const task = selection.kind === "task"
        ? input.inbox.tasks.find((t) => t.id === selection.id)
        : undefined;
      const selectedID = task
        ? destination === "task-home" ? undefined : sessionFor(task.id)
        : selection.id;
      selectionOrigin = task ? "assigned" : "legacy";
      if (task && selectedID) remember(task, selectedID);
      selectionRevision++;
      store.update((draft) => {
        draft.selected = selection.kind === "task" ? { ...selection } : {
          kind: "legacy",
          id: rootFor(selectedID ?? selection.id)!,
        };
        draft.sessionID = selectedID;
        delete draft.preview;
      });
    },
    observeSelection(sessionID: string, taskMember?: true): void {
      refresh();
      if (
        !byID.has(sessionID)
      ) throw new Error("Unknown project session");
      const task = taskFor(sessionID);
      const unassigned = !taskMember &&
        legacyUnassignedRoot(nodes.get(sessionID)?.membership);
      selectionOrigin = task || taskMember
        ? "assigned"
        : unassigned
        ? "legacy"
        : undefined;
      selectionRevision++;
      store.update((draft) => {
        const root = rootFor(sessionID);
        draft.selected = root && !task?.closed && (task || unassigned)
          ? {
            kind: task ? "task" : "legacy",
            id: root,
          }
          : undefined;
        draft.sessionID = sessionID;
        if (task) remember(task, sessionID);
        if (!task && unassigned && root) draft.preview = root;
        else delete draft.preview;
      });
    },
    ensureTask(sessionID, options) {
      refresh();
      return persist(sessionID, options);
    },
    async pin(
      sessionID: string,
      options?: RequestOptions,
    ): Promise<TaskRecord> {
      const pending = this.ensureTask(sessionID, options);
      const revision = selectionRevision;
      const task = await pending;
      if (!stopped && revision === selectionRevision) {
        selectionRevision++;
        store.update((draft) => {
          draft.selected = { kind: "task", id: task.id };
          draft.sessionID = sessionID;
          delete draft.preview;
        });
      }
      return task;
    },
    async rename<T>(
      sessionID: string,
      title: string,
      action: () => Promise<T>,
      options?: RequestOptions,
    ): Promise<T> {
      refresh();
      const phantom = tabs().some((tab) =>
        tab.kind === "phantom" && tab.id === sessionID
      );
      if (!phantom) return await action();
      const named = {
        id: sessionID,
        directory: lookup(sessionID)!.directory,
        title,
      };
      const renamed = Promise.resolve().then(action);
      const promoting = persist(sessionID, options, named, renamed);
      const result = await renamed;
      await promoting;
      // Only authoritative membership reconciles selection. A late rename must
      // not select a task after the reader has moved to another session.
      return result;
    },
    close(sessionID) {
      refresh();
      selectionRevision++;
      for (const [task, saved] of remembered) {
        if (saved.id === sessionID) remembered.delete(task);
      }
      store.update((draft) => {
        if (draft.preview === sessionID) delete draft.preview;
        if (draft.sessionID === sessionID) {
          selectionOrigin = undefined;
          delete draft.selected;
          delete draft.sessionID;
          delete draft.preview;
        }
      });
    },
    stop() {
      if (stopped) return;
      stopped = true;
      ordering.stop();
      standalone.stop();
      selectionRevision++;
      for (const waiters of taskWaiters.values()) {
        for (const resolve of waiters) resolve(false);
      }
      taskWaiters.clear();
      promotions.clear();
      remembered.clear();
      input = {
        directory: "",
        entries: [],
        inbox: {
          projects: [],
          tasks: [],
          seen: {},
          finishes: {},
          pathTemplates: [],
        },
      };
      store.update((draft) => {
        delete draft.selected;
        delete draft.preview;
        delete draft.sessionID;
        draft.revision++;
      });
    },
  };
  return model;
}
