// SPDX-License-Identifier: LGPL-3.0-only
import type {
  InboxSnapshot,
  IndexEntry,
  IndexMetadata,
  SessionListRow,
  SessionStructure,
  TaskRecord,
} from "@otk/protocol";
import {
  type DiscoveredRoot,
  discoveredRootID,
  entityKey,
  projectSessionHierarchy,
  type SessionHierarchyNode,
  taskEntityID,
} from "@otk/protocol";
import type { InboxStatus, OpenedMark, OperationAttention } from "./inbox.ts";
import {
  combinedLamp,
  createEntityStateStore,
  entityLamp,
  type EntityStateStore,
} from "./entity-state.ts";
import { createStableOrder } from "./stable-order.ts";
import { sessionTitle } from "./session-title.ts";
import { createState, type StateFactory } from "./state.ts";
import type { RequestOptions } from "./requests.ts";
import {
  createTrail,
  type TrailCrumb,
  type TrailModel,
} from "./task-breadcrumbs.ts";
import { publishedTaskGroups, type TabGroups } from "./tab-groups.ts";
import {
  discoveredMembership,
  discoveredScopes,
} from "./discovered-membership.ts";
import {
  createTaskNavigation,
  emptyTaskNavigation,
  type TaskLocation,
  type TaskNavigationView,
} from "./task-navigation.ts";
import { createSessionTree } from "./session-tree.ts";
import type { DisclosureState } from "./disclosure.ts";
import {
  DISCOVERED_TAB,
  readRememberedTaskSessions,
  REMEMBERED_TASK_LIMIT,
  type RememberedTaskSession,
  writeRememberedTaskSessions,
} from "./remembered-sessions.ts";
export {
  DISCOVERED_TAB,
  readRememberedTaskSessions,
  writeRememberedTaskSessions,
} from "./remembered-sessions.ts";
export type TabSelection = { kind: "task"; id: TaskRecord["id"] } | {
  kind: "discovered";
  sessionID?: string;
};
interface TabRow {
  dependencies?: number;
  unsentDrafts?: number;
  id: string;
  title: string;
  sessions: string[];
  status: InboxStatus;
  lamp: import("@otk/protocol").EntityLamp;
}
export type InboxTab =
  & TabRow
  & (
    | { kind: "task"; task: TaskRecord }
    | { kind: "discovered"; count: number }
  );
type TaskTab = Extract<InboxTab, { kind: "task" }>;
type DiscoveredTab = Extract<InboxTab, { kind: "discovered" }>;
type PendingTaskTab = TaskTab & { unsettled?: boolean; placeholder?: boolean };
export type ProjectStripTab = PendingTaskTab;

/** Show known project tabs immediately rather than hiding them behind a loading spinner. */
export function shouldShowProjectTabs(
  membershipPending: boolean,
  tabCount: number,
): boolean {
  return !membershipPending || tabCount > 0;
}

/** The scrollable strip contains tasks only; the Session Map has a fixed home. */
export function projectTabStrip(
  items: readonly InboxTab[],
  preview?: (rows: readonly TaskTab[]) => readonly PendingTaskTab[],
): { tasks: readonly PendingTaskTab[]; tabs: readonly ProjectStripTab[] } {
  const rows = items.filter((item) => item.kind === "task");
  const tasks: readonly PendingTaskTab[] = preview?.(rows) ?? rows;
  return { tasks, tabs: tasks };
}

/** Build a strip tab for a client-side pending draft task using the shared
 * entity store so its amber lamp and tooltip track unsent composer content. */
export function projectDraftStripTab(
  draft: import("./task-navigation.ts").PendingTaskMember,
  entities: EntityStateStore,
  order: number,
): ProjectStripTab {
  const entity = entities.isStale
    ? undefined
    : entities.get(entityKey("session", draft.id));
  const publication = entityLamp(entity);
  return {
    kind: "task",
    id: draft.id,
    title: draft.name ?? draft.label,
    sessions: [],
    status: publication.state,
    lamp: publication,
    dependencies: entity?.dependencies,
    unsentDrafts: entity?.unsentDrafts,
    task: {
      id: draft.id,
      directory: draft.target.directory,
      name: draft.name ?? draft.label,
      order,
      sessions: [],
    },
  };
}

export type SessionMapSession = SessionStructure & {
  opened?: boolean;
  /** Owner-published attention keeps unopened discoveries active. */
  active?: boolean;
  archived?: boolean;
  deleted?: unknown;
};
export interface SessionMapFilters {
  showClosed: boolean;
  showSubsessions: boolean;
}
export const DEFAULT_SESSION_MAP_FILTERS: SessionMapFilters = {
  showClosed: false,
  showSubsessions: false,
};
export interface SessionMapFilterCounts {
  closedCount: number;
  subsessionCount: number;
  hiddenSubCounts: Map<string, number>;
}
/** Archived roots and idle roots explicitly lacking an open mark (opened: false)
 * live under Closed (N); active attention always keeps roots visible. */
export function sessionMapClosed(
  session: Pick<SessionMapSession, "archived" | "opened" | "active">,
): boolean {
  return !session.active && (!!session.archived || session.opened === false);
}
type MapBranch = {
  root: SessionMapSession;
  task?: TaskRecord;
  sessions: SessionMapSession[];
};
/** Borrow published ownership once and keep descendants with their root. */
function sessionMapBranches(
  project: { directory: string; directories?: readonly string[] },
  tasks: readonly TaskRecord[],
  sessions: readonly SessionMapSession[],
): MapBranch[] {
  const scopes = new Set([project.directory, ...project.directories ?? []]);
  const owners = publishedTaskGroups(sessions, tasks).owners;
  const byTask = new Map(tasks.map((task) => [task.id, task]));
  const roots = new Map<string, MapBranch>();
  for (const root of sessions) {
    if (root.parentID || root.deleted) continue;
    const owner = owners.get(root.id);
    const task = owner?.kind === "task" ? byTask.get(owner.id) : undefined;
    if (
      task ? !scopes.has(task.directory) : (
        root.hierarchy?.membership?.kind !== "unassigned" ||
        !scopes.has(root.hierarchy.rootDirectory ?? root.directory)
      )
    ) continue;
    roots.set(root.id, { root, task, sessions: [] });
  }
  for (const session of sessions) {
    if (session.deleted) continue;
    const root = session.hierarchy?.rootID ?? session.id;
    roots.get(root)?.sessions.push(session);
  }
  return [...roots.values()];
}
function branchFilterCounts(
  branches: readonly MapBranch[],
  filters: SessionMapFilters,
): SessionMapFilterCounts {
  const hiddenSubCounts = new Map<string, number>();
  let closedCount = 0, subsessionCount = 0;
  for (const branch of branches) {
    const closed = sessionMapClosed(branch.root);
    if (closed) closedCount++;
    if (closed && !filters.showClosed) continue;
    const count = branch.sessions.length - 1;
    subsessionCount += count;
    if (!filters.showSubsessions && count) {
      hiddenSubCounts.set(branch.root.id, count);
    }
  }
  return { closedCount, subsessionCount, hiddenSubCounts };
}
/** Toolbar totals precede search, excluding branches hidden by Closed. */
export function sessionMapFilterCounts(
  project: { directory: string; directories?: readonly string[] },
  tasks: readonly TaskRecord[],
  sessions: readonly SessionMapSession[],
  filters: SessionMapFilters = DEFAULT_SESSION_MAP_FILTERS,
): SessionMapFilterCounts {
  return branchFilterCounts(
    sessionMapBranches(project, tasks, sessions),
    filters,
  );
}
/** Local choices persist independently for each project/task map scope. */
export function createSessionMapPreferences(
  factory: StateFactory = createState,
) {
  const store = factory<
    { choices: Record<string, Partial<SessionMapFilters>> }
  >({ choices: {} });
  return {
    filters(
      scope: string,
      emptyTask = false,
      closedCount = 0,
    ): SessionMapFilters {
      const choice = store.state.choices[scope];
      return {
        showClosed: choice?.showClosed ?? (emptyTask && closedCount > 0),
        showSubsessions: choice?.showSubsessions ?? false,
      };
    },
    toggle(
      scope: string,
      name: keyof SessionMapFilters,
      current: SessionMapFilters,
    ) {
      store.update((draft) => {
        draft.choices[scope] = {
          ...draft.choices[scope],
          [name]: !current[name],
        };
      });
    },
  };
}
/** Searching reveals branches without overwriting the user's durable fold. */
export function sessionMapDisclosure(
  binding: DisclosureState,
  searching: () => boolean,
): DisclosureState {
  return {
    ...binding,
    open: () => searching() || binding.open(),
    set: (open) => searching() ? Promise.resolve() : binding.set(open),
  };
}
export interface ProjectSessionMap {
  openedTasks: { task: TaskRecord; sessions: SessionMapSession[] }[];
  tasklessOpened: SessionMapSession[];
  discovered: SessionMapSession[];
  taskHistory: { task: TaskRecord; sessions: SessionMapSession[] }[];
  filterCounts: SessionMapFilterCounts;
}

/** Assemble one deduplicated Session map across contributing checkout leaves. */
export function collectSessionMapInputs(input: {
  directory: string;
  directories: readonly string[];
  tasks: readonly TaskRecord[];
  listed: readonly SessionMapSession[];
  entries: readonly SessionMapSession[];
  discoveredRoots: ReadonlyMap<string, DiscoveredRoot>;
  opened: ReadonlySet<string>;
  isActive(sessionID: string): boolean;
  sessionRecord?(
    sessionID: string,
  ): Pick<SessionMapSession, "title" | "archived"> | undefined;
}): {
  project: { directory: string; directories: readonly string[] };
  tasks: TaskRecord[];
  sessions: SessionMapSession[];
  sessionsByID: ReadonlyMap<string, SessionMapSession>;
} {
  const tasksByID = new Map<string, TaskRecord>();
  for (const task of input.tasks) tasksByID.set(task.id, task);
  const known = new Map<string, SessionMapSession>();
  for (const session of input.listed) known.set(session.id, session);
  if (input.sessionRecord) {
    for (const [id, session] of known) {
      const record = input.sessionRecord(id);
      if (!record) continue;
      known.set(id, {
        ...session,
        ...(record.title ? { title: record.title } : {}),
        ...(record.archived !== undefined ? { archived: record.archived } : {}),
      });
    }
  }
  for (const session of input.entries) known.set(session.id, session);
  const rootHierarchy = projectSessionHierarchy([
    ...input.discoveredRoots.values(),
  ], []);
  for (const root of input.discoveredRoots.values()) {
    const existing = known.get(root.id);
    const record = existing ? undefined : input.sessionRecord?.(root.id);
    known.set(root.id, {
      ...existing,
      ...root,
      ...(!root.title && record?.title ? { title: record.title } : {}),
      ...(record?.archived !== undefined ? { archived: record.archived } : {}),
      hierarchy: rootHierarchy.get(root.id),
    });
  }
  const sessionsByID = new Map<string, SessionMapSession>();
  const sessions: SessionMapSession[] = [];
  for (const session of known.values()) {
    const unified: SessionMapSession = {
      ...session,
      opened: input.opened.has(session.id),
      active: input.isActive(session.id),
    };
    sessions.push(unified);
    sessionsByID.set(unified.id, unified);
  }
  return {
    project: {
      directory: input.directory,
      directories: [...new Set([input.directory, ...input.directories])],
    },
    tasks: [...tasksByID.values()],
    sessions,
    sessionsByID,
  };
}

/** Partition owner-current metadata and opened marks, never infer activity from
 * a title, archive flag or the presence of a session in a native list. */
export function projectSessionMap(
  project: { directory: string; directories?: readonly string[] },
  tasks: readonly TaskRecord[],
  sessions: readonly SessionMapSession[],
  filters: SessionMapFilters = DEFAULT_SESSION_MAP_FILTERS,
): ProjectSessionMap {
  const branches = sessionMapBranches(project, tasks, sessions);
  const filterCounts = branchFilterCounts(branches, filters);
  const opened = new Map<string, ProjectSessionMap["openedTasks"][number]>();
  const history = new Map<string, ProjectSessionMap["taskHistory"][number]>();
  const tasklessOpened: SessionMapSession[] = [],
    discovered: SessionMapSession[] = [];
  for (const branch of branches) {
    const closed = sessionMapClosed(branch.root);
    if (closed && !filters.showClosed) continue;
    const members = filters.showSubsessions ? branch.sessions : [branch.root];
    if (branch.task) {
      const bucket = closed || branch.task.closed ? history : opened;
      let group = bucket.get(branch.task.id);
      if (!group) {
        bucket.set(branch.task.id, group = { task: branch.task, sessions: [] });
      }
      group.sessions.push(...members);
    } else {
      (branch.root.opened && !closed ? tasklessOpened : discovered).push(
        ...members,
      );
    }
  }
  const order = (a: { task: TaskRecord }, b: { task: TaskRecord }) =>
    a.task.order - b.task.order;
  return {
    openedTasks: [...opened.values()].sort(order),
    tasklessOpened,
    discovered,
    taskHistory: [...history.values()].sort(order),
    filterCounts,
  };
}

/** Reuse the canonical tree projection for each partition. Only headings and
 * group identities differ; session rows keep the shared row template. */
export function sessionMapRows(
  project: { directory: string; directories?: readonly string[] },
  map: ProjectSessionMap,
  query = "",
): SessionListRow[] {
  const tree = createSessionTree();
  const needle = query.trim().toLocaleLowerCase();
  const heading = (
    group: string,
    title: string,
    count: number,
  ): SessionListRow => ({
    key: `heading:${group}`,
    kind: "heading",
    role: "section",
    group,
    title,
    count,
  });
  function rows(
    sessions: readonly SessionMapSession[],
    tasks: readonly TaskRecord[],
    group?: string,
  ): SessionListRow[] {
    const titles = new Map(
      sessions.map((session) => [session.id, session.title]),
    );
    const projected = tree.rows(
      sessions,
      tasks,
      project.directory,
      tasks.some((task) =>
          needle && task.name.toLocaleLowerCase().includes(needle)
        )
        ? ""
        : query,
      [project.directory, ...project.directories ?? []],
    );
    return projected.map((row) =>
      row.kind === "session"
        ? {
          ...row,
          role: "session" as const,
          title: titles.get(row.id) ?? row.title,
          hiddenSubs: map.filterCounts.hiddenSubCounts.get(row.id),
          taskTitle: tasks[0]?.name,
        }
        : {
          ...row,
          role: "task" as const,
          count: projected.filter((item) =>
            item.kind === "session" && item.depth === 0 &&
            item.group === row.group
          ).length,
        }
    ).flatMap((row) =>
      group ? row.kind === "session" ? [{ ...row, group }] : [] : [row]
    );
  }
  const opened = map.openedTasks.flatMap(({ task, sessions }) =>
    rows(sessions, [task])
  );
  const taskless = rows(map.tasklessOpened, [], "map-taskless");
  const discovered = rows(map.discovered, [], "discovered");
  const history = map.taskHistory.flatMap(({ task, sessions }) =>
    rows(sessions, [task], "map-history")
  );
  const section = (
    group: string,
    title: string,
    content: SessionListRow[],
    count: number,
  ) => content.length ? [heading(group, title, count), ...content] : [];
  const roots = (content: SessionListRow[]) =>
    content.filter((row) => row.kind === "session" && row.depth === 0).length;
  return [
    ...section(
      "map-opened-tasks",
      "Opened tasks",
      opened,
      opened.filter((row) => row.role === "task").length,
    ),
    ...section("map-taskless", "Opened sessions", taskless, roots(taskless)),
    ...section("discovered", "Discovered", discovered, roots(discovered)),
    ...section("map-history", "Task history", history, roots(history)),
  ];
}

export function tabFace(
  item:
    | Pick<TaskTab, "kind" | "title">
    | Pick<DiscoveredTab, "kind" | "title" | "count">,
): { title: string; count: number | undefined; label: string } {
  const title = item.title || "Task";
  const count = item.kind === "discovered" ? item.count : undefined;
  return {
    title,
    count,
    label: count === undefined ? item.title || "Session" : `${title} ${count}`,
  };
}
const sameItems = <T>(a: readonly T[], b: readonly T[]) =>
  a === b || a.length === b.length && a.every((value, at) => value === b[at]);
const sameTask = (a: TaskRecord, b: TaskRecord) =>
  a === b || a.id === b.id && a.directory === b.directory &&
    a.name === b.name && a.order === b.order && a.closed === b.closed &&
    a.closeRevision === b.closeRevision &&
    a.reopenSession === b.reopenSession &&
    sameItems(a.sessions, b.sessions);
export interface TabInput {
  /** Invalidation identity for source-free handles from the project projection. */
  version?: number;
  /** Source availability for standalone snapshots. Live callers borrow the
   * entity replica's freshness; native work inventory also uses this hint. */
  connected?: boolean;
  directory: string;
  /** Resolved checkout membership supplied by the shared project owner. */
  directories?: readonly string[];
  /** Contributing scopes for Session map attention, separate from task tabs. */
  discoveredDirectories?: readonly string[];
  entries: readonly (IndexMetadata & OperationAttention)[];
  /** Borrowed cross-project ancestor context, never another metadata store. */
  context?: readonly (IndexMetadata & OperationAttention)[];
  /** Deprecated standalone input, not a membership preference. */
  followParent?: boolean;
  taskActivity?: Readonly<Record<string, InboxStatus>>;
  membershipPending?: boolean;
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
  /** Production tabs only borrow the accepted location. */
  navigation?(): TaskLocation | undefined;
  /** Names a session the project's metadata does not hold yet. */
  title?(sessionID: string): string | undefined;
  opened?(): ReadonlyMap<string, OpenedMark>;
  taskNavigation?(path: TrailModel["path"]): TaskNavigationView | undefined;
  rememberedStorage?: { storage: Storage | null; key: string };
}
export interface TabState {
  selected?: TabSelection;
  sessionID?: string;
  revision: number;
}
export interface ClientTabs {
  membershipPending(): boolean;
  trail(): TrailModel;
  taskNavigation(): TaskNavigationView;
  sessionTitle(id: string): string;
  state: TabState;
  entities(): EntityStateStore;
  tabEntityKey(tab: Pick<InboxTab, "id" | "kind">): string | undefined;
  discovered(): DiscoveredTab | undefined;
  taskMembers(id: string): readonly Pick<
    import("./task-navigation.ts").TaskMember,
    "id" | "title" | "lamp" | "dependencies" | "unsentDrafts"
  >[];
  subscribe(listener: (state: TabState) => void): () => void;
  tabs(): InboxTab[];
  taskTabs(): TaskTab[];
  /** Naming for the selected tab, independent of the tab population. */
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
  /** The owning task or discovered family's title. */
  taskTitleFor(id: string): string | undefined;
  /** The same session membership used by this tab's supervision lamp. */
  belongsToTab(tabID: string, sessionID: string): boolean;
  rememberedFor(taskID: string): string | undefined;
  sessionFor(taskID: string, excluding?: readonly string[]): string | undefined;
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
/** Task and Discovered navigation against published membership. */
export function createTabs(
  promote: (
    session: TabSession,
    options?: RequestOptions,
  ) => Promise<TaskRecord>,
  factory: StateFactory = createState,
  sources?: TabSources,
): ClientTabs {
  const store = factory({ revision: 0 });
  const standaloneRoute = sources?.navigation
    ? undefined
    : createTaskNavigation(
      (_project, id) => {
        void store.state.revision;
        prepare();
        return taskByID.get(id);
      },
      factory,
      { entry: (_, id) => lookup(id), entities: () => entities() },
    );
  const route = sources?.navigation ?? standaloneRoute!.follow;
  const local = (selection?: TabSelection, member?: string) =>
    standaloneRoute?.accept(
      selection?.kind === "task"
        ? {
          sidecarId: "",
          directory: input.directory,
          kind: "task",
          taskID: selection.id,
          member,
        }
        : {
          sidecarId: "",
          directory: input.directory,
          kind: selection ? "discovered" : "project",
          member,
        },
    );
  const state: TabState = {
    get revision() {
      return store.state.revision;
    },
    get sessionID() {
      return route()?.member;
    },
    get selected(): TabSelection | undefined {
      const location = route();
      if (location?.kind === "task") {
        return { kind: "task", id: location.taskID };
      }
      if (location?.kind === "discovered") {
        return location.member
          ? { kind: "discovered", sessionID: location.member }
          : { kind: "discovered" };
      }
      return undefined;
    },
  };
  const promotions = new Map<string, Promise<TaskRecord>>();
  const rememberedStorage = sources?.rememberedStorage;
  const remembered = rememberedStorage
    ? readRememberedTaskSessions(
      rememberedStorage.storage,
      rememberedStorage.key,
    )
    : new Map<string, RememberedTaskSession>();
  function persistRemembered() {
    if (rememberedStorage) {
      writeRememberedTaskSessions(
        rememberedStorage.storage,
        rememberedStorage.key,
        remembered,
      );
    }
  }
  let awaitingTask = false;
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
    directory === input.directory ||
    (input.directories ?? []).includes(directory);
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
  let tasks: TaskRecord[] = [];
  let derived: TabInput | undefined;
  let contextSource: readonly Entry[] | undefined;
  let ordered: TaskTab[] = [], cachedOrder = ordered;
  let cachedTabs: InboxTab[] = ordered;
  let aggregate: DiscoveredTab | undefined;
  let orderDirty = true;
  const ordering = createStableOrder<TaskTab>(() => {
    orderDirty = true;
    store.update((s) => s.revision++);
  });
  const publishTrail = createTrail();
  const prepare = () => {
    if (derived === input) return;
    derived = input;
    const context = input.context ?? input.entries;
    // Versioned project handles borrow immutable publications; standalone
    // callers may mutate their own snapshot before calling update again.
    const sameContext = input.version !== undefined && contextSource &&
      sameItems(contextSource, context);
    if (!sameContext) {
      nodes = new Map(context.flatMap((row) => {
        const node = row.hierarchy;
        return node ? [[row.id, node]] : [];
      }));
      byID = new Map(context.map((row) => [row.id, row]));
      contextSource = context;
    }
    const nextTasks = input.inbox.tasks.filter((task) =>
      belongs(task.directory)
    );
    if (sameContext && sameItems(tasks, nextTasks)) return;
    tasks = nextTasks;
    taskByID = new Map(tasks.map((t) => [t.id, t]));
    partition = undefined;
  };
  const grouping = () => {
    prepare();
    return partition ??= publishedTaskGroups([...byID.values()], tasks, nodes);
  };
  let stripGroups: TabGroups | undefined,
    stripReplica: EntityStateStore | undefined;
  let stripRevision = -1, stripStale = false;
  let launchers: { task: TaskRecord; roots: string[]; key: string }[] = [];
  let taskRows = new Map<string, TaskTab>();
  function taskTabs(): TaskTab[] {
    void store.state.revision;
    const groups = grouping();
    const replica = entities(),
      revision = replica.revision,
      stale = replica.isStale;
    const structureChanged = groups !== stripGroups;
    if (
      !structureChanged && replica === stripReplica &&
      revision === stripRevision &&
      stale === stripStale && !orderDirty
    ) return ordered;
    if (structureChanged) {
      const byTask = new Map(
        groups.groups.filter((group) =>
          group.kind === "task" && group.launchable
        ).map((group) => [group.id, group.roots]),
      );
      launchers = tasks.flatMap((task) => {
        const roots = byTask.get(task.id);
        return !task.closed && roots
          ? [{ task, roots, key: groupKey(task.id, "task") }]
          : [];
      });
    }
    stripGroups = groups;
    stripReplica = replica;
    stripRevision = revision;
    stripStale = stale;
    let changed = structureChanged || orderDirty;
    const rows = launchers.map(({ task, roots, key }): TaskTab => {
      const entity = stale ? undefined : replica.get(key);
      const publication = entityLamp(entity),
        status = publication.state,
        dependencies = entity?.dependencies,
        unsentDrafts = entity?.unsentDrafts,
        working = publication.working === true;
      const previous = taskRows.get(task.id);
      if (
        previous && sameTask(previous.task, task) &&
        previous.title === task.name &&
        previous.status === status && previous.dependencies === dependencies &&
        previous.unsentDrafts === unsentDrafts &&
        !!previous.lamp.working === working &&
        sameItems(previous.sessions, roots)
      ) return previous;
      changed = true;
      return {
        kind: "task",
        task,
        id: task.id,
        title: task.name,
        sessions: roots.slice(),
        status,
        lamp: publication,
        dependencies,
        unsentDrafts,
      };
    });
    if (changed) {
      taskRows = new Map(rows.map((row) => [row.id, row]));
      const next = ordering.order(
        rows,
        (tab) => ({ position: taskByID.get(tab.id)?.order }),
      );
      if (!sameItems(ordered, next)) ordered = next;
    }
    orderDirty = false;
    return ordered;
  }
  function tabs(): InboxTab[] {
    const rows = taskTabs(), last = discovered();
    if (cachedOrder !== rows || last !== cachedTabs[rows.length]) {
      cachedOrder = rows;
      cachedTabs = last ? [...rows, last] : rows;
    }
    return cachedTabs;
  }
  function discovered(): DiscoveredTab | undefined {
    void store.state.revision;
    const replica = entities();
    const keys = discoveredScopes(
      input.directory,
      input.discoveredDirectories ?? input.directories,
    );
    const roots = discoveredMembership(replica, keys);
    const sessions = [...roots.keys()];
    const count = sessions.length;
    const unsentDrafts = replica.isStale ? undefined : keys.reduce(
      (sum, key) => sum + (replica.get(key)?.unsentDrafts ?? 0),
      0,
    ) || undefined;
    if (!count && !unsentDrafts) return aggregate = undefined;
    const publication = combinedLamp(replica, keys);
    const dependencies = replica.isStale ? undefined : keys.reduce(
      (sum, key) => sum + (replica.get(key)?.dependencies ?? 0),
      0,
    ) || undefined;
    if (
      aggregate?.count === count && aggregate.status === publication.state &&
      !!aggregate.lamp.working === !!publication.working &&
      aggregate.dependencies === dependencies &&
      aggregate.unsentDrafts === unsentDrafts &&
      aggregate.sessions.every((id) => roots.has(id))
    ) return aggregate;
    return aggregate = {
      kind: "discovered",
      id: DISCOVERED_TAB,
      title: "Discovered",
      count,
      sessions,
      status: publication.state,
      lamp: publication,
      dependencies,
      unsentDrafts,
    };
  }
  const ancestry = () => {
    void store.state.revision;
    return publishTrail(
      grouping().owners,
      byID,
      entities(),
      state.sessionID,
    );
  };
  let previousAncestry: TrailModel | undefined;
  let visibleTrail: TrailModel | undefined;
  const trail = () => {
    const full = ancestry();
    if (route()?.kind !== "task") return full;
    const marks = sources?.opened?.();
    const crumbs = full.path.filter(({ id }) =>
      id === state.sessionID ||
      (marks ? marks.has(id) : entities().get(entityKey("session", id))?.opened)
    );
    if (
      previousAncestry === full && visibleTrail &&
      sameItems(visibleTrail.crumbs, crumbs)
    ) return visibleTrail;
    previousAncestry = full;
    return visibleTrail = { ...full, crumbs };
  };
  const taskNavigation = (): TaskNavigationView => {
    const path = ancestry().path;
    return sources?.taskNavigation?.(path) ?? standaloneRoute?.current(path) ??
      emptyTaskNavigation;
  };
  const lookup = (id: string) => {
    prepare();
    return byID.get(id);
  };
  const inDiscovered = (id: string) => {
    const entry = lookup(id);
    const root = discoveredRootID(entry?.hierarchy);
    return !!root && !entry?.deleted && belongs(
      byID.get(root)?.directory ??
        entry?.hierarchy?.rootDirectory ?? entry?.directory ?? "",
    );
  };
  const taskFor = (id: string) => {
    const owner = grouping().owners.get(id);
    return owner?.kind === "task" ? taskByID.get(owner.id) : undefined;
  };
  const contains = (task: TaskRecord, id: string) =>
    taskFor(id)?.id === task.id;
  const isOpen = (id: string) => {
    const marks = sources?.opened?.();
    return marks
      ? marks.has(id)
      : entities().get(entityKey("session", id))?.opened === true;
  };
  const remember = (task: TaskRecord, id: string) => {
    if (!task.closed) {
      const saved = remembered.get(task.id);
      if (
        saved?.id === id && saved.closeRevision === task.closeRevision &&
        [...remembered.keys()].filter((key) => key !== DISCOVERED_TAB).at(
            -1,
          ) ===
          task.id
      ) {
        return;
      }
      remembered.delete(task.id);
      remembered.set(task.id, { id, closeRevision: task.closeRevision });
      const keys = [...remembered.keys()].filter((key) =>
        key !== DISCOVERED_TAB
      );
      if (keys.length > REMEMBERED_TASK_LIMIT) remembered.delete(keys[0]);
      persistRemembered();
    }
  };
  const rememberedFor = (taskID: string): string | undefined => {
    prepare();
    const task = taskByID.get(taskID), saved = remembered.get(taskID);
    if (taskID === DISCOVERED_TAB) {
      return saved && inDiscovered(saved.id) ? saved.id : undefined;
    }
    if (
      !task || task.closed || !saved ||
      saved.closeRevision !== task.closeRevision
    ) return;
    return contains(task, saved.id) ? saved.id : undefined;
  };
  function sessionFor(taskID: string, excluding: readonly string[] = []) {
    const groups = grouping();
    const task = taskByID.get(taskID);
    if (!task || task.closed) return undefined;
    return [
      rememberedFor(taskID),
      task.reopenSession,
      ...task.sessions,
      ...groups.owners.keys(),
    ].find((id): id is string =>
      !!id && !excluding.includes(id) && isOpen(id) && contains(task, id) &&
      !byID.get(id)?.deleted
    );
  }
  function persist(
    sessionID: string,
    options?: RequestOptions,
    named?: TabSession,
    ready?: Promise<unknown>,
  ): Promise<TaskRecord> {
    const owner = taskFor(sessionID);
    if (owner) return Promise.resolve(owner);
    const root = discoveredRootID(nodes.get(sessionID));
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
    state,
    membershipPending() {
      void store.state.revision;
      return input.membershipPending === true;
    },
    entities,
    taskNavigation,
    sessionTitle(id) {
      void store.state.revision;
      return sessionTitle(id, lookup(id)?.title ?? sources?.title?.(id));
    },
    tabEntityKey: (tab) =>
      tab.kind === "task" ? groupKey(tab.id, "task") : undefined,
    discovered,
    subscribe: (listener) => store.subscribe(() => listener(state)),
    tabs,
    taskTabs,
    taskMembers(id) {
      void store.state.revision;
      const group = grouping().groups.find((group) =>
        group.kind === "task" && group.id === id
      );
      const replica = entities();
      return group?.members.map((id) => {
        const value = replica.isStale
          ? undefined
          : replica.get(entityKey("session", id));
        return {
          id,
          title: sessionTitle(
            id,
            byID.get(id)?.title ?? sources?.title?.(id),
          ),
          lamp: entityLamp(value),
          dependencies: value?.dependencies,
          unsentDrafts: value?.unsentDrafts,
        };
      }) ?? [];
    },
    selectedTitle() {
      void store.state.revision;
      prepare();
      const selected = state.selected;
      return selected?.kind === "task"
        ? taskByID.get(selected.id)?.name
        : selected
        ? "Discovered sessions"
        : undefined;
    },
    tasks() {
      void store.state.revision;
      prepare();
      return [...tasks].sort((a, b) => a.order - b.order);
    },
    holdOrder() {
      taskTabs();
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
    taskFor(id) {
      void store.state.revision;
      return taskFor(id);
    },
    taskTitleFor(id) {
      void store.state.revision;
      const owner = grouping().owners.get(id);
      if (owner?.kind === "task") return taskByID.get(owner.id)?.name;
      const published = byID.get(id)?.hierarchy;
      if (
        published?.taskTitle !== undefined
      ) {
        return published.taskTitle;
      }
      if (!owner) return undefined;
      return sessionTitle(
        owner.id,
        byID.get(owner.id)?.title ?? sources?.title?.(owner.id),
      );
    },
    belongsToTab(tabID, sessionID) {
      void store.state.revision;
      return tabID === DISCOVERED_TAB
        ? inDiscovered(sessionID)
        : grouping().owners.get(sessionID)?.id === tabID;
    },
    crumbs: () => trail().crumbs,
    trail,
    path: () => ancestry().path,
    rememberedFor,
    sessionFor,
    update(next: TabInput): void {
      if (stopped) return;
      if (next.version !== undefined && input === next) return;
      const changedProject = next.directory !== input.directory;
      if (changedProject) {
        ordering.reset();
        orderDirty = true;
      }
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
      let cleared = false;
      store.update((draft) => {
        draft.revision++;
        for (const task of tasks) {
          if (task.closed && remembered.delete(task.id)) cleared = true;
        }
        if (changedProject) {
          awaitingTask = false;
          standaloneRoute?.accept();
        }
        const saved = remembered.get(DISCOVERED_TAB);
        if (
          saved && lookup(saved.id)?.hierarchy?.ancestry === "complete" &&
          !inDiscovered(saved.id)
        ) {
          remembered.delete(DISCOVERED_TAB);
        }
        const previous = state.selected;
        if (
          previous?.kind === "task" &&
          !tasks.some(({ id, closed }) => id === previous.id && !closed)
        ) {
          local(undefined, state.sessionID);
        }
        const id = state.sessionID;
        if (id && byID.has(id)) {
          const task = taskFor(id);
          if (standaloneRoute) local(selectionFor(id), id);
          if (task) remember(task, id);
          else if (inDiscovered(id)) remembered.set(DISCOVERED_TAB, { id });
        }
      });
      if (cleared) persistRemembered();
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
      const task = selection.kind === "task"
        ? taskByID.get(selection.id)
        : undefined;
      if (selection.kind === "task" && (!task || task.closed)) {
        throw new Error("Unknown tab");
      }
      const selectedID = task
        ? destination === "task-home" ? undefined : sessionFor(task.id)
        : selection.kind === "discovered"
        ? selection.sessionID
        : undefined;
      awaitingTask = false;
      if (task && selectedID) remember(task, selectedID);
      if (selection.kind === "discovered" && selectedID) {
        remembered.set(DISCOVERED_TAB, { id: selectedID });
      }
      selectionRevision++;
      local(selection, selectedID);
      store.update((draft) => {
        draft.revision++;
      });
    },
    observeSelection(sessionID: string, taskMember?: true): void {
      refresh();
      if (
        !byID.has(sessionID)
      ) throw new Error("Unknown project session");
      const task = taskFor(sessionID);
      awaitingTask = !!taskMember && !task;
      selectionRevision++;
      local(selectionFor(sessionID), sessionID);
      if (task) remember(task, sessionID);
      store.update((draft) => {
        draft.revision++;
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
        local({ kind: "task", id: task.id }, sessionID);
        store.update((draft) => {
          draft.revision++;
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
      if (!inDiscovered(sessionID)) return await action();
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
      let cleared = false;
      for (const [task, saved] of remembered) {
        if (saved.id === sessionID) {
          remembered.delete(task);
          cleared = true;
        }
      }
      if (cleared) persistRemembered();
      if (state.sessionID === sessionID) {
        awaitingTask = false;
        standaloneRoute?.accept();
      }
      store.update((draft) => {
        draft.revision++;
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
      standaloneRoute?.accept();
      store.update((draft) => {
        draft.revision++;
      });
    },
  };
  function selectionFor(id: string): TabSelection | undefined {
    const task = taskFor(id);
    if (task) {
      awaitingTask = false;
      return task.closed ? undefined : { kind: "task", id: task.id };
    }
    if (!awaitingTask && inDiscovered(id)) {
      remembered.set(DISCOVERED_TAB, { id });
      return { kind: "discovered", sessionID: id };
    }
  }
  return model;
}
