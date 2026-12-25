// SPDX-License-Identifier: LGPL-3.0-only
import { projectTree } from "./project-tree.ts";
import {
  createEntityStateStore,
  entityFresh,
  type EntityStateStore,
  freshEntity,
} from "./entity-state.ts";
import { entityKey, FailureCause, inboxSnapshotRecord } from "@otk/protocol";
import type {
  AcknowledgedSessions,
  AcknowledgeScope,
  EntityState,
  InboxBaseline,
  InboxOp,
  InboxSnapshot,
  IndexMetadata,
  ProjectRecord,
  ProjectStatus,
  ProjectSummary,
  ProjectTopology,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
  TaskOpenWitness,
  TaskRecord,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import { equalRecordContent, reconcileKeyed } from "./reconcile-keyed.ts";
import type { TabSession } from "./tabs.ts";
import { reportDiagnostic } from "./diagnostics.ts";
import { checkoutLabel, folderName, worktreeLabel } from "./project-names.ts";
import { sidebarTimer, type SidebarTiming } from "./sidebar-timer.ts";
import {
  placeProjectRow,
  projectBranchPlacement,
  type ProjectPlacement,
} from "./project-placement.ts";
import type { ClientIntent, IntentGroups, RequestOptions } from "./requests.ts";

/** Own a writable dictionary while retaining the unchanged received records. */
function inboxRecords<T>(
  previous: Record<string, T> | undefined,
  incoming: Record<string, T>,
): Record<string, T> {
  return Object.fromEntries(reconcileKeyed(
    previous && Object.entries(previous),
    Object.entries(incoming),
    ([key]) => key,
  ));
}

/** Keep keyed updates cheap; take the canonical order only when serializing. */
function serializableInbox(snapshot: InboxSnapshot): InboxSnapshot {
  return Object.defineProperty(snapshot, "toJSON", {
    value: () => {
      const ordered = { ...snapshot };
      const record = <T>(values: Record<string, T>) =>
        inboxSnapshotRecord(Object.entries(values));
      ordered.seen = record(snapshot.seen);
      ordered.finishes = record(snapshot.finishes);
      if (snapshot.entities) ordered.entities = record(snapshot.entities);
      if (snapshot.summaries) ordered.summaries = record(snapshot.summaries);
      if (snapshot.supervision) {
        ordered.supervision = record(snapshot.supervision);
      }
      return ordered;
    },
  });
}

/** The interactive receipt advances the selected turn, not the work list
 * whose helper rows and termination actions publish together on Inbox credit. */
function withCreditedWorkList(
  selected: EntityState | null,
  credited: EntityState | null | undefined,
): EntityState | null {
  const liveWork = credited?.evidence?.liveWork;
  if (!selected?.evidence || selected.evidence.liveWork === liveWork) {
    return selected;
  }
  const { liveWork: _selectedList, ...evidence } = selected.evidence;
  return {
    ...selected,
    evidence: { ...evidence, ...(liveWork && { liveWork }) },
  };
}

/** Wait for the consumer's authoritative replica, not merely the write receipt. */
export function awaitAcknowledged(
  store: EntityStateStore,
  { sessions, closed }: AcknowledgedSessions,
  signal: AbortSignal,
): Promise<void> {
  if (!sessions.length && !closed?.length) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = () => {
      if (signal.aborted || store.isStale) {
        cleanup();
        const reason =
          "The lamps did not update. Reload to see the current state.";
        reject(new FailureCause(reason, { reason }));
      } else if (
        (closed ?? []).every((id) =>
          !store.get(entityKey("session", id))?.opened
        ) &&
        sessions.every(({ sessionID, terminal, runID }) => {
          const value = store.get(entityKey("session", sessionID));
          // A receipt spans the whole subtree, not the socket's leased rows.
          // An unleased entity has no local lamp to wait for.
          return !value || (value.terminal ?? 0) > terminal ||
            (!!runID && !!value.runID && value.runID !== runID) ||
            (value.counts.unseen === 0 &&
              value.evidence?.helper !== "finished");
        })
      ) {
        cleanup();
        resolve();
      }
    };
    const release = store.observeChanges(finish);
    const cleanup = () => {
      release();
      signal.removeEventListener("abort", finish);
    };
    signal.addEventListener("abort", finish, { once: true });
    finish();
  });
}

export type InboxStatus = ProjectStatus;
export interface OperationAttention {
  operationStatus?: InboxStatus;
}
/** Retained finish marks are unread only while their session is live. */
export function unread(
  session: Pick<IndexMetadata, "id" | "deleted">,
  inbox: Pick<InboxSnapshot, "entities">,
): boolean {
  if (session.deleted) return false;
  return (inbox.entities?.[entityKey("session", session.id)]?.counts.unseen ??
    0) > 0;
}
export interface InboxProject extends ProjectRecord, Partial<ProjectPlacement> {
  dependencies?: number;
  topology?: ProjectTopology;
  availability?: ProjectSummary["availability"];
  archived?: boolean;
  depth?: number;
  level?: "project" | "worktree";
  artwork?: "avatar" | "none";
  displayName?: string;
  worktreeTitle?: { text: string; tooltip: string };
  parentLabel?: string;
  /** The persisted intent when it differs from the row's placement. */
  inactivePolicy?: boolean;
  group?: "active" | "discovered" | "inactive" | "archived";
  /** Older injected projections without a source are tracked projects. */
  source?: "tracked" | "index" | "template";
  status: InboxStatus;
  unread: boolean;
  unseenCount?: number | null;
  timer?: SidebarTiming;
  /** Unused: names are not tinted by visit age (S4). Optional only so
   * standalone fixtures that still name it keep type-checking. */
  ageing?: number;
}
/** O(1) lookup index over ProjectSummary scope/membership projections. */
export interface ProjectDirectoryIndex {
  resolve(directory: string, repoID?: string): string;
}
function recordProjectLeaf(
  map: Map<string, string | null>,
  directory: string,
  leaf: string,
): void {
  const existing = map.get(directory);
  if (existing === undefined) map.set(directory, leaf);
  else if (existing !== leaf) map.set(directory, null);
}
/** Build an O(1) scope -> leaf directory index matching `projectDirectory`. */
export function createProjectDirectoryIndex(
  summaries: Readonly<Record<string, ProjectSummary>>,
): ProjectDirectoryIndex {
  const byDirectory = new Map<string, string | null>();
  const byRepoDirectory = new Map<string, Map<string, string | null>>();
  for (const summary of Object.values(summaries)) {
    let matchedAny: Set<string> | undefined;
    let matchedByRepo: Map<string, Set<string>> | undefined;
    if (summary.memberships?.length) {
      matchedAny = new Set();
      matchedByRepo = new Map();
      for (const membership of summary.memberships) {
        matchedAny.add(membership.directory);
        recordProjectLeaf(
          byDirectory,
          membership.directory,
          membership.leafDirectory,
        );
        let repoMatched = matchedByRepo.get(membership.repoID);
        if (!repoMatched) {
          matchedByRepo.set(membership.repoID, repoMatched = new Set());
        }
        repoMatched.add(membership.directory);
        let repoMap = byRepoDirectory.get(membership.repoID);
        if (!repoMap) {
          byRepoDirectory.set(membership.repoID, repoMap = new Map());
        }
        recordProjectLeaf(
          repoMap,
          membership.directory,
          membership.leafDirectory,
        );
      }
    }
    const topology = summary.topology;
    if (!topology || !summary.scopes?.length) continue;
    const repoMatched = matchedByRepo?.get(topology.repoID);
    let repoMap = byRepoDirectory.get(topology.repoID);
    for (const scope of summary.scopes) {
      if (!matchedAny?.has(scope)) {
        recordProjectLeaf(byDirectory, scope, topology.leafDirectory);
      }
      if (!repoMatched?.has(scope)) {
        if (!repoMap) {
          byRepoDirectory.set(topology.repoID, repoMap = new Map());
        }
        recordProjectLeaf(repoMap, scope, topology.leafDirectory);
      }
    }
  }
  return {
    resolve(directory: string, repoID?: string): string {
      const hit = repoID === undefined
        ? byDirectory.get(directory)
        : byRepoDirectory.get(repoID)?.get(directory);
      return hit ?? directory;
    },
  };
}
/** Consume the owner's exact scope projection; never infer membership from paths. */
export function projectDirectory(
  directory: string,
  summaries: Readonly<Record<string, ProjectSummary>>,
  repoID?: string,
): string {
  const leaves = new Set<string>();
  for (const summary of Object.values(summaries)) {
    const memberships = summary.memberships?.filter((m) =>
      m.directory === directory && (repoID === undefined || m.repoID === repoID)
    );
    if (memberships?.length) {
      for (const membership of memberships) {
        leaves.add(membership.leafDirectory);
      }
      continue;
    }
    const topology = summary.topology;
    if (!topology || repoID !== undefined && topology.repoID !== repoID) {
      continue;
    }
    if (summary.scopes?.includes(directory)) leaves.add(topology.leafDirectory);
  }
  return leaves.size === 1 ? [...leaves][0] : directory;
}
type HierarchyRow<T> = T & {
  level: "project" | "worktree";
  artwork: "avatar" | "none";
  displayName: string;
};
// Projection rows are immutable owner snapshots. Presentation must retain their
// identity on digest-only publications, without retaining retired source rows.
const hierarchyRows = new WeakMap<
  InboxProject,
  { key: string; row: InboxProject }
>();
/** Shorten a worktree label only when nested beneath its parent row. */
export function nestedWorktreeTitle(
  displayName: string,
  directory: string,
  main: string | undefined,
  depth: number,
  siblingNames: readonly string[],
): { text: string; tooltip: string } | undefined {
  if (depth <= 0 || !main || main === directory) return undefined;
  return {
    text: worktreeLabel(displayName, folderName(main), siblingNames),
    tooltip: `${displayName}\n${directory}`,
  };
}
/** Hierarchy is presentation only: directory/task identities are never rewritten. */
export function projectHierarchy<
  T extends InboxProject & {
    sidecarId?: string;
    summary?: Pick<ProjectSummary, "presentation">;
  },
>(
  rows: readonly T[],
): HierarchyRow<T>[] {
  const result: HierarchyRow<T>[] = [];
  const walk = (
    node: ReturnType<typeof projectTree<T>>[number],
    depth = 0,
    parentLabel?: string,
    siblingNames: readonly string[] = [],
  ) => {
    const row = node.project;
    const main = row.topology?.canonicalRoot;
    const worktree = !!main && main !== row.directory;
    // Use the name already resolved by the project projection, including an
    // acknowledged rename whose authoritative summary is still in flight.
    const displayName = row.displayName ?? checkoutLabel(row.directory, {
      presentation: row.summary?.presentation,
      topology: row.topology,
    });
    const presentation = {
      level: worktree ? "worktree" as const : "project" as const,
      artwork: worktree ? "none" as const : "avatar" as const,
      displayName,
      worktreeTitle: nestedWorktreeTitle(
        displayName,
        row.directory,
        main,
        depth,
        siblingNames,
      ),
    };
    const placement = projectBranchPlacement(
      row,
      node.children.map((child) => child.project),
    );
    const label = parentLabel ?? row.parentLabel;
    const key = JSON.stringify([
      presentation,
      placement,
      parentLabel ? depth : row.depth,
      label,
    ]);
    let cached = hierarchyRows.get(row);
    if (!cached || cached.key !== key) {
      const value = {
        ...row,
        ...placement,
        ...(parentLabel && { depth, parentLabel: label }),
        ...presentation,
      };
      cached = { key, row: value };
      hierarchyRows.set(row, cached);
    }
    result.push(cached.row as HierarchyRow<T>);
    const childrenNames = node.children.map((child) =>
      folderName(child.project.directory)
    );
    for (const child of node.children) {
      walk(child, depth + 1, displayName, childrenNames);
    }
  };
  for (const root of projectTree(rows)) walk(root);
  return result;
}
export { projectGroup } from "./project-placement.ts";
/** Shared project classification used by both `inboxProjects` and `ProjectProjection`. */
export function classifyProject(input: {
  summary?: ProjectSummary;
  record?: ProjectRecord;
  discovered?: boolean;
  entity?: EntityState;
  memberCount: number;
  liveMember: boolean;
  tasksCount: number;
  addedLive: boolean;
  summaryReady?: boolean;
}): {
  present: boolean;
  hasSessions: boolean;
  status: InboxStatus;
  dependencies: number | undefined;
  archived: boolean;
  placement: ReturnType<typeof placeProjectRow>;
} {
  const { summary, record, entity } = input;
  const status = entity?.state ?? "none";
  const dependencies = entity?.dependencies;
  const archived = summary?.archived === true;
  const hasSessions = summary?.hasSessions ??
    (summary?.sessionCount != null
      ? summary.sessionCount > 0
      : input.liveMember || input.summaryReady === true);
  const present = !!(input.memberCount || input.tasksCount ||
    input.addedLive || record?.inactive || input.discovered ||
    summary?.hasSessions || summary?.locationForms ||
    summary?.dependencies || (dependencies ?? 0) > 0 ||
    (summary?.sessionCount ?? 0) > 0 ||
    summary && summary.hasSessions === undefined);
  const placement = placeProjectRow({
    lifecycle: summary,
    status,
    dependencies,
    liveWork: entity?.liveWork,
    inactive: !!record?.inactive,
    hasSessions,
  });
  return { present, hasSessions, status, dependencies, archived, placement };
}

/** One projection shared by the column, collapsed rail and tab badges. */
export function inboxProjects(
  entries: readonly (IndexMetadata & OperationAttention)[],
  inbox: InboxSnapshot,
  now: number,
): InboxProject[] {
  const directoryIndex = createProjectDirectoryIndex(inbox.summaries ?? {});
  const resolve = (directory: string, repoID?: string) =>
    directoryIndex.resolve(directory, repoID);
  entries = entries.map((entry) => ({
    ...entry,
    directory: resolve(entry.directory, entry.projectID),
  }));
  const records = new Map<string, ProjectRecord>();
  for (const record of inbox.projects) {
    const directory = resolve(record.directory);
    if (!records.has(directory) || directory === record.directory) {
      records.set(directory, { ...record, directory });
    }
  }
  const sessionsByDir = new Map<string, IndexMetadata[]>();
  for (const entry of entries) {
    const list = sessionsByDir.get(entry.directory) ?? [];
    list.push(entry);
    sessionsByDir.set(entry.directory, list);
  }
  const stateFor = (directory: string) =>
    inbox.entities?.[entityKey("project", directory)];
  const classify = (
    directory: string,
    record?: ProjectRecord,
    memberCount = 0,
  ) => {
    const dirSessions = sessionsByDir.get(directory) ?? [];
    return classifyProject({
      summary: inbox.summaries?.[directory],
      record,
      discovered: inbox.discovered?.includes(directory),
      entity: stateFor(directory),
      memberCount,
      liveMember: dirSessions.some((entry) => !entry.deleted),
      tasksCount: 0,
      addedLive: false,
    });
  };
  const tracked = [...records.values()].filter((project) => {
    const info = classify(project.directory, project);
    return project.inactive || inbox.discovered?.includes(project.directory) ||
      (info.dependencies ?? 0) > 0 || info.hasSessions ||
      !!inbox.summaries?.[project.directory]?.locationForms;
  }).map(
    (project) => {
      const entity = stateFor(project.directory);
      const status = entity?.state ?? "none";
      return {
        ...project,
        source: "tracked" as const,
        status,
        unread: (entity?.counts.unseen ?? 0) > 0,
        timer: sidebarTimer(
          status,
          entity?.runStartedAt,
          now,
          project,
        ),
      };
    },
  );
  const known = new Set(tracked.map((p) => p.directory));
  const indexed = new Map<string, IndexMetadata[]>();
  for (const entry of entries) {
    if (known.has(entry.directory)) continue;
    const sessions = indexed.get(entry.directory) ?? [];
    sessions.push(entry);
    indexed.set(entry.directory, sessions);
  }
  for (const summary of Object.values(inbox.summaries ?? {})) {
    if (
      !known.has(summary.directory) &&
      (summary.hasSessions || summary.locationForms ||
        stateFor(summary.directory)?.dependencies) &&
      !indexed.has(summary.directory) &&
      resolve(summary.directory) === summary.directory
    ) {
      indexed.set(summary.directory, []);
    }
  }
  const discovered = [...indexed.keys()].map((directory): InboxProject => {
    known.add(directory);
    const entity = stateFor(directory);
    const status = entity?.state ?? "none";
    return {
      directory,
      source: "index",
      added: false,
      inactive: false,
      lastVisit: 0,
      status,
      timer: sidebarTimer(
        status,
        entity?.runStartedAt,
        now,
      ),
      unread: (entity?.counts.unseen ?? 0) > 0,
    };
  });
  const templates = [
    ...new Set((inbox.discovered ?? []).map((d) => resolve(d))),
  ].filter((p) => !known.has(p))
    .map((directory): InboxProject => ({
      directory,
      source: "template",
      added: false,
      inactive: false,
      lastVisit: 0,
      status: "none",
      unread: false,
    }));
  return projectHierarchy(
    [...tracked, ...discovered, ...templates].map((row) => {
      const summary = inbox.summaries?.[row.directory];
      const entity = stateFor(row.directory);
      const info = classifyProject({
        summary,
        record: row,
        discovered: inbox.discovered?.includes(row.directory),
        entity,
        memberCount: indexed.has(row.directory) ? 1 : 0,
        liveMember: indexed.has(row.directory) ||
          (sessionsByDir.get(row.directory) ?? []).some((e) => !e.deleted),
        tasksCount: 0,
        addedLive: false,
      });
      return {
        ...row,
        ...info.placement,
        dependencies: info.dependencies,
        unseenCount: entity?.counts.unseen ?? null,
        archived: info.archived,
        topology: summary?.topology,
        availability: summary?.availability,
      };
    }),
  );
}
export interface InboxRpc {
  call<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>,
    signal?: AbortSignal | RequestOptions,
  ): Promise<RpcResult<M>>;
  readonly intents?: IntentGroups;
  intent?(): ClientIntent;
}
export interface InboxState {
  /** The initial snapshot is unknown until its first accepted metadata frame. */
  ready: boolean;
  inbox: InboxSnapshot;
}
export interface InboxChanges {
  settlements?: readonly import("@otk/protocol").SettlementChange[];
  openedEchoes?: readonly import("@otk/protocol").OpenedEcho[];
  baseline: boolean;
  /** Changed single-state keys; no client re-aggregation. */
  entities?: readonly string[];
  /** Known facts for sessions newly in the view, not new events. */
  admitted?: boolean;
  projects: readonly string[];
  sessions: readonly string[];
  tasks: boolean;
  discovery: boolean;
}
export interface InboxModel {
  stop(): void;
  state: InboxState;
  /** Last accepted or retained task answer for this project. */
  projectTasks(directory: string): TaskRecord[] | undefined;
  /** True when `projectTasks(directory)` is serving cached or retained tasks
   * while waiting for a fresh live `inbox.snapshot` on this connection. */
  tasksRevalidating?(directory: string): boolean;
  /** Seed frame-0 cached sidebar metadata before live WS baseline arrives. */
  seed?(cached: {
    projects: readonly ProjectRecord[];
    summaries?: Record<string, ProjectSummary>;
    tasks?: readonly TaskRecord[];
  }): void;
  /** Seed frame-0 cached project tasks for a directory before live inbox.snapshot. */
  seedProjectTasks?(directory: string, tasks: readonly TaskRecord[]): void;
  /** Seed multiple frame-0 cached project task lists in a single reactive flush. */
  seedProjects?(
    entries: readonly { directory: string; tasks: readonly TaskRecord[] }[],
  ): void;
  /** Clear pre-live cached seed (e.g., on principal switch before live baseline). */
  clearSeed?(): void;
  /** Merge background-hydrated project tasks without overwriting fenced live rows. */
  mergeProjectTasks?(directory: string, tasks: readonly TaskRecord[]): void;
  taskProjection(
    facts: import("@otk/protocol").TaskProjectionReceipt["inbox"],
  ): boolean;
  invalidateProjectTasks(): void;
  /** Presentation view of the entity replica: receipt times and transitions. */
  readonly entities: EntityStateStore;
  subscribe(listener: (state: InboxState) => void): () => void;
  observeChanges(listener: (changes: InboxChanges) => void): () => void;
  receive(frame: ServerFrame): void;
  openedMarks(): ReadonlyMap<string, OpenedMark>;
  setOpened(
    sessionID: string,
    opened: boolean,
    title?: string,
    task?: TaskOpenWitness,
  ): Promise<boolean>;
  promote(session: TabSession, options?: RequestOptions): Promise<TaskRecord>;
  openProject(directory: string): Promise<void>;
  openSession(
    sessionID: string,
    directory: string,
    terminal?: number,
    policy?: {
      focused?: boolean;
      visible?: boolean;
      unseen?: boolean;
      runID?: string;
    },
  ): Promise<boolean>;
  /** Single `sessions.seen` policy gate enforcing freshness, focus/visibility,
   * unseen state, positive terminal, and runID (F2). */
  acknowledgeView?(input: {
    sessionID: string;
    directory?: string;
    terminal?: number;
    runID?: string;
    unseen?: boolean;
    focused: boolean;
    visible: boolean;
    visit?: boolean;
    options?: RequestOptions;
  }): Promise<boolean>;
  acknowledge(
    scope: AcknowledgeScope,
    options?: RequestOptions,
  ): Promise<AcknowledgedSessions>;
  clearAttention(scope: AcknowledgeScope, signal?: AbortSignal): Promise<void>;
  visit(directory: string, options?: RequestOptions): Promise<unknown>;
  /** Acknowledge the session's current unseen finish, if any. With `displayed`,
   * only while that captured terminal is still the unseen one. */
  acknowledgeIfUnseen(
    sessionID: string,
    options?: RequestOptions,
    displayed?: number,
  ): Promise<unknown>;
  act<T>(
    directory: string,
    action: () => Promise<T>,
    options?: RequestOptions,
    sessionID?: string,
  ): Promise<T>;
}

export function changedEntityKeys(
  before: InboxSnapshot["entities"],
  after: InboxSnapshot["entities"],
): string[] {
  return [
    ...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]),
  ]
    .filter((key) => !equalRecordContent(before?.[key], after?.[key]));
}

/** Authoritative unseen finish target for a session (`counts.unseen > 0`). */
export function unseenSessionFinish(
  entities:
    & Pick<EntityStateStore, "get">
    & Partial<Pick<EntityStateStore, "isStale" | "isFresh">>,
  sessionID: string,
): { sessionID: string; terminal: number; runID?: string } | undefined {
  const value = freshEntity(entities, entityKey("session", sessionID));
  const terminal = value?.terminal ?? 0;
  if (!value || (value.counts.unseen ?? 0) <= 0 || terminal <= 0) {
    return undefined;
  }
  return {
    sessionID,
    terminal,
    ...(value.runID ? { runID: value.runID } : {}),
  };
}
export interface OpenedMark {
  openedAt?: number;
  pendingOrder?: number;
}
/** Demote live per-directory task answers into stale-while-revalidate storage
 * across reconnects without evicting previously cached sibling directories. */
export function retainProjectTasks(
  retained: Map<string, TaskRecord[]>,
  live: ReadonlyMap<string, TaskRecord[]>,
  summaries: Readonly<Record<string, ProjectSummary>> | ProjectDirectoryIndex,
): void {
  const index =
    typeof (summaries as ProjectDirectoryIndex).resolve === "function"
      ? summaries as ProjectDirectoryIndex
      : createProjectDirectoryIndex(
        summaries as Readonly<Record<string, ProjectSummary>>,
      );
  for (const [scope, tasks] of live) {
    retained.set(index.resolve(scope), tasks);
  }
}

/** Selected-entity receipts carry the view epoch, not the directory epoch. */
export function acceptsSelectedEntityEpoch(
  frameEpoch: number,
  viewEpoch: number | undefined,
): boolean {
  return frameEpoch === viewEpoch;
}

/** Connection-local model; the caller owns routing, clock scheduling and errors. */
export function createInbox(
  rpc: InboxRpc,
  factory: StateFactory = createState,
  report: (error: unknown) => void = (error) =>
    console.error("Visit bookkeeping failed after successful action", error),
  currentEpoch?: () => number,
  /** The connection's reactive state, for stale entity presentation (D6). */
  connected?: () => boolean,
  currentScope?: () => string | undefined,
  currentViewEpoch?: () => number,
): InboxModel {
  // Accepted metadata is invocation-current, like ClientIndex. Framework state
  // publishes a dependency clock; deferred binding cannot govern reduced facts.
  const current: InboxState = {
    ready: false,
    inbox: serializableInbox({
      projects: [],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
    }),
  };
  const clock = factory({ revision: 0 });
  interface ScopedTaskTable {
    tasks: TaskRecord[];
    live: boolean;
    baselineRevision: number;
    evidence: Map<string, { revision: number; cut?: number; receipt?: true }>;
    receipts: Map<string, { revision: number; task: TaskRecord }>;
  }
  const createTaskTable = (): ScopedTaskTable => ({
    tasks: [],
    live: false,
    baselineRevision: -1,
    evidence: new Map(),
    receipts: new Map(),
  });
  const taskTables = new Map<string, ScopedTaskTable>();
  const unscopedTasks = createTaskTable();
  const tableFor = (scope: string | undefined): ScopedTaskTable => {
    if (scope === undefined) return unscopedTasks;
    let table = taskTables.get(scope);
    if (!table) taskTables.set(scope, table = createTaskTable());
    return table;
  };
  const resolvedTasks = new Map<
    string,
    { tasks: TaskRecord[]; live: boolean }
  >();
  let directoryIndex: ProjectDirectoryIndex | undefined;
  const currentDirectoryIndex = (): ProjectDirectoryIndex =>
    directoryIndex ??= createProjectDirectoryIndex(
      current.inbox.summaries ?? {},
    );
  const resolveDirectory = (directory: string, repoID?: string): string =>
    currentDirectoryIndex().resolve(directory, repoID);
  let taskScope: string | undefined;
  const activeTaskTable = (): ScopedTaskTable => tableFor(taskScope);
  const resolveTasks = () => {
    resolvedTasks.clear();
    const index = currentDirectoryIndex();
    for (const [scope, table] of taskTables) {
      if (table.live) continue;
      resolvedTasks.set(index.resolve(scope), {
        tasks: table.tasks,
        live: false,
      });
    }
    for (const [scope, table] of taskTables) {
      if (!table.live) continue;
      resolvedTasks.set(index.resolve(scope), {
        tasks: table.tasks,
        live: true,
      });
    }
  };
  const answerTasks = (scope: string) => {
    const index = currentDirectoryIndex();
    const leaf = index.resolve(scope);
    for (const [key, entry] of taskTables) {
      if (key !== scope && !entry.live && index.resolve(key) === leaf) {
        taskTables.delete(key);
      }
    }
    const table = tableFor(scope);
    table.live = true;
    resolveTasks();
  };
  const advance = () => {
    reconcileOpenedChoices();
    clock.update((draft) => draft.revision++);
  };
  const invalidateProjectTasks = () => {
    taskScope = undefined;
    let hadLive = false;
    for (const table of taskTables.values()) {
      if (table.live) {
        table.live = false;
        hadLive = true;
      }
    }
    if (!hadLive) return;
    resolveTasks();
    advance();
  };
  const entityStates = createEntityStateStore({
    read: () => current.inbox.entities,
    factory,
    connected,
  });
  let entitySequence = 0;
  const entitySequences = new Map<string, number>();
  type Choice = {
    intent: ClientIntent;
    opened: boolean;
    order: number;
    /** Monotonic entity sequence before this provisional change. */
    baseSeq: number;
    saved?: true;
  };
  const choices = new Map<string, Choice[]>();
  let openOrder = 0;
  let choiceEpoch = 0;
  const openQueues = new Map<string, Promise<unknown>>();
  const openedEntity = (id: string) =>
    current.inbox.entities?.[entityKey("session", id)];
  const sessionSeq = (id: string) =>
    entitySequences.get(entityKey("session", id)) ?? 0;
  function projectOpenedChoice(
    marks: Map<string, OpenedMark>,
    id: string,
    choice: Choice,
  ) {
    if (choice.opened) {
      if (!marks.has(id)) marks.set(id, { pendingOrder: choice.order });
    } else if (sessionSeq(id) === choice.baseSeq) marks.delete(id);
  }
  const openedMarks = (): ReadonlyMap<string, OpenedMark> => {
    void clock.state.revision;
    const marks = new Map<string, OpenedMark>();
    for (const entity of entityStates.values()) {
      if (entity.kind === "session" && entity.opened) {
        marks.set(entity.id, { openedAt: entity.openedAt });
      }
    }
    for (const [id, changes] of choices) {
      for (const choice of changes) projectOpenedChoice(marks, id, choice);
    }
    return marks;
  };
  const settle = (
    id: string,
    tag: Pick<ClientIntent, "clientID" | "key">,
    applied = true,
  ) => {
    const changes = choices.get(id);
    if (!changes) return false;
    const at = changes.findIndex(({ intent }) =>
      intent.clientID === tag.clientID && intent.key === tag.key
    );
    if (at < 0) return false;
    // An applied write supersedes earlier choices. A no-op only retires itself.
    if (applied) changes.splice(0, at + 1);
    else changes.splice(at, 1);
    if (!changes.length) choices.delete(id);
    return true;
  };
  function reconcileOpenedChoices(): void {
    for (const [id, changes] of choices) {
      const accepted = openedEntity(id);
      const seq = sessionSeq(id);
      for (const choice of [...changes]) {
        // A receipt can precede the replica. Keep the provisional projection
        // only until the replica agrees or advances past baseSeq.
        if (
          choice.saved &&
          (!!accepted?.opened === choice.opened || seq > choice.baseSeq)
        ) {
          settle(id, choice.intent);
        }
      }
    }
  }
  const acknowledge = (scope: AcknowledgeScope, options?: RequestOptions) =>
    rpc.call("sessions.acknowledge", scope, options);
  const state: InboxState = {
    get ready() {
      void clock.state.revision;
      return current.ready;
    },
    get inbox() {
      void clock.state.revision;
      return current.inbox;
    },
  };
  let generation: string | undefined, revision = -1, epoch = 0, alive = true;
  let taskGeneration: string | undefined;
  function resetTaskTableEvidence(table: ScopedTaskTable): void {
    table.baselineRevision = -1;
    table.evidence.clear();
    table.receipts.clear();
  }
  function resetTaskEvidence(nextGeneration?: string): void {
    taskGeneration = nextGeneration;
    resetTaskTableEvidence(unscopedTasks);
    for (const table of taskTables.values()) resetTaskTableEvidence(table);
  }
  function acceptTaskEvidence(
    table: ScopedTaskTable,
    id: string,
    stamp: number,
    evidence: { generation: string; cut?: number },
  ): boolean {
    if (taskGeneration !== evidence.generation) {
      resetTaskEvidence(evidence.generation);
    }
    const before = table.evidence.get(id);
    const floor = evidence.cut === undefined
      ? Math.max(before?.revision ?? -1, table.baselineRevision)
      : (before?.revision ?? -1);
    if (evidence.cut === undefined ? stamp <= floor : stamp < floor) {
      return false;
    }
    table.evidence.set(id, {
      revision: stamp,
      cut: evidence.cut === undefined
        ? before?.cut
        : Math.max(before?.cut ?? -1, evidence.cut),
      ...(evidence.cut === undefined ? { receipt: true as const } : {}),
    });
    if (evidence.cut !== undefined) table.receipts.delete(id);
    return true;
  }
  const entityReceipts = new Map<
    string,
    {
      revision: number;
      value: EntityState | null;
      selected?: true;
    }
  >();
  const entityVersions = new Map<string, number>();
  let baselineEntityVersion = -1;
  let entityReceiptGeneration: string | undefined;
  function writeEntity(
    key: string,
    value: NonNullable<InboxSnapshot["entities"]>[string] | null,
  ) {
    if (equalRecordContent(current.inbox.entities?.[key], value ?? undefined)) {
      return false;
    }
    if (value) (current.inbox.entities ??= {})[key] = value;
    else delete current.inbox.entities?.[key];
    return true;
  }
  function paintEntity(...change: Parameters<typeof writeEntity>): boolean {
    if (!writeEntity(...change)) return false;
    entitySequences.set(change[0], ++entitySequence);
    return true;
  }
  let summaryRevision = 0;
  let settlementGeneration: string | undefined;
  let settlementRevision = 0;
  let observedSummary: { generation: string; revision: number } | undefined;
  let recoveryController: AbortController | undefined;
  let recovering: Promise<void> | undefined;
  let observed: { generation: string; revision: number } | undefined;
  const listeners = new Set<(changes: InboxChanges) => void>();
  const publish = (changes: InboxChanges) => {
    for (const listener of listeners) listener(changes);
  };
  function setDiscoveryFailure(
    inbox: InboxSnapshot,
    failure: InboxSnapshot["discoveryFailure"],
  ): void {
    if (failure === undefined) delete inbox.discoveryFailure;
    else inbox.discoveryFailure = failure;
  }
  const baseline = (value: InboxBaseline) => {
    if ((value.epoch ?? 0) < (currentEpoch?.() ?? 0)) return;
    if (generation !== undefined && value.generation !== generation) return;
    if (
      value.generation === generation && (value.revision < revision ||
        (value.summaryRevision ?? 0) < summaryRevision)
    ) return;
    const previous = current.inbox, ready = current.ready, scope = taskScope;
    if (
      entityReceiptGeneration && entityReceiptGeneration !== value.generation
    ) {
      entityReceipts.clear();
    }
    entityReceiptGeneration = value.generation;
    if (settlementGeneration !== value.generation) settlementRevision = 0;
    settlementGeneration = value.generation;
    generation = value.generation;
    revision = value.revision;
    if (taskGeneration !== value.generation) {
      resetTaskEvidence(value.generation);
    }
    const hasValidEpoch = value.epoch !== undefined &&
      value.epoch >= (currentEpoch?.() ?? 0);
    const nextScope = hasValidEpoch ? currentScope?.() : undefined;
    const table = tableFor(nextScope);
    const baseTaskStamp = value.taskRevision ?? -1;
    table.baselineRevision = Math.max(table.baselineRevision, baseTaskStamp);
    const taskCut = { generation: value.generation, cut: value.revision };
    const incomingTasks = new Map(value.inbox.tasks.map((t) => [t.id, t]));
    const nextTasks: TaskRecord[] = [];
    for (const task of value.inbox.tasks) {
      const accepted = acceptTaskEvidence(
        table,
        task.id,
        baseTaskStamp,
        taskCut,
      );
      const protectedReceipt = !accepted
        ? table.receipts.get(task.id)
        : undefined;
      nextTasks.push(protectedReceipt ? protectedReceipt.task : task);
    }
    for (const prev of table.tasks) {
      if (incomingTasks.has(prev.id)) continue;
      if (!acceptTaskEvidence(table, prev.id, baseTaskStamp, taskCut)) {
        const protectedReceipt = table.receipts.get(prev.id);
        nextTasks.push(protectedReceipt ? protectedReceipt.task : prev);
      }
    }
    for (const [id, receipt] of table.receipts) {
      if (receipt.revision <= baseTaskStamp) {
        table.receipts.delete(id);
      } else if (!nextTasks.some((t) => t.id === id)) {
        nextTasks.push(receipt.task);
      }
    }
    const reconciledTasks = reconcileKeyed(
      table.tasks,
      nextTasks,
      (task) => task.id,
    );
    table.tasks = reconciledTasks;
    baselineEntityVersion = value.entityRevision ?? -1;
    entityVersions.clear();
    summaryRevision = value.summaryRevision ?? 0;
    const next: InboxSnapshot = {
      ...value.inbox,
      projects: reconcileKeyed(current.inbox.projects, [
        ...value.inbox.projects,
      ], (project) => project.directory),
      tasks: reconciledTasks,
      seen: { ...value.inbox.seen },
      finishes: { ...value.inbox.finishes },
      ...(value.inbox.summaries
        ? { summaries: inboxRecords(previous.summaries, value.inbox.summaries) }
        : {}),
      ...(value.inbox.supervision
        ? {
          supervision: inboxRecords(
            previous.supervision,
            value.inbox.supervision,
          ),
        }
        : {}),
      ...(value.inbox.entities
        ? { entities: inboxRecords(previous.entities, value.inbox.entities) }
        : {}),
    };
    setDiscoveryFailure(next, next.discoveryFailure);
    current.inbox = serializableInbox(next);
    directoryIndex = undefined;
    for (const [key, receipt] of entityReceipts) {
      if (receipt.revision <= baselineEntityVersion) entityReceipts.delete(key);
      else {
        writeEntity(
          key,
          receipt.selected
            ? withCreditedWorkList(receipt.value, next.entities?.[key])
            : receipt.value,
        );
      }
    }
    // Only the content left after newer receipts counts as a change.
    for (
      const key of changedEntityKeys(previous.entities, current.inbox.entities)
    ) entitySequences.set(key, ++entitySequence);
    const equal = equalRecordContent(previous, current.inbox);
    if (equal) current.inbox = previous;
    if (hasValidEpoch) {
      taskScope = nextScope;
      if (taskScope !== undefined) answerTasks(taskScope);
      else resolveTasks();
    } else resolveTasks();
    current.ready = true;
    if (ready && equal && scope === taskScope && !entityStates.isStale) return;
    advance();
    entityStates.observe("all", "historical");
    publish({
      baseline: true,
      projects: [],
      sessions: [],
      tasks: true,
      discovery: true,
    });
  };
  const recover = () => {
    if (recovering) return;
    const at = epoch;
    const controller = new AbortController();
    recoveryController = controller;
    const work = (async () => {
      for (;;) {
        const value = await rpc.call("inbox.get", {}, controller.signal);
        if (!alive || at !== epoch || controller.signal.aborted) return;
        if (
          observed && !observedSummary && generation === observed.generation &&
          revision >= observed.revision
        ) {
          observed = undefined;
          return;
        }
        // An asynchronous baseline cannot cover a later observed patch. Reacquire
        // instead of retaining an unbounded replay log or dropping a mark.
        if (
          observed?.generation === value.generation &&
          observed.revision > value.revision
        ) continue;
        if (
          observedSummary?.generation === value.generation &&
          observedSummary.revision > (value.summaryRevision ?? 0)
        ) continue;
        if (
          value.generation === generation &&
          (value.summaryRevision ?? 0) < summaryRevision
        ) continue;
        if (generation !== value.generation) generation = undefined;
        baseline(value);
        observed = undefined;
        observedSummary = undefined;
        return;
      }
    })().catch((error) => {
      if (alive && at === epoch && !controller.signal.aborted) {
        reportDiagnostic(report, error);
      }
    }).finally(() => {
      if (recovering === work) recovering = undefined;
    });
    recovering = work;
  };
  const apply = (draft: InboxSnapshot, op: InboxOp) => {
    switch (op.op) {
      case "entity.upsert":
        return paintEntity(entityKey(op.value.kind, op.value.id), op.value);
      case "entity.remove":
        return paintEntity(op.key, null);
      case "project.upsert": {
        const at = draft.projects.findIndex((p) =>
          p.directory === op.project.directory
        );
        if (equalRecordContent(draft.projects[at], op.project)) return false;
        const rows = [...draft.projects];
        if (at < 0) rows.push(op.project);
        else rows[at] = op.project;
        draft.projects = rows.sort((a, b) =>
          a.directory.localeCompare(b.directory)
        );
        break;
      }
      case "project.remove":
        if (!draft.projects.some((p) => p.directory === op.directory)) {
          return false;
        }
        draft.projects = draft.projects.filter((p) =>
          p.directory !== op.directory
        );
        break;
      case "task.upsert": {
        const at = draft.tasks.findIndex((t) => t.id === op.task.id);
        if (equalRecordContent(draft.tasks[at], op.task)) return false;
        if (at < 0) draft.tasks.push(op.task);
        else draft.tasks[at] = op.task;
        draft.tasks.sort((a, b) =>
          a.order - b.order || a.id.localeCompare(b.id)
        );
        break;
      }
      case "task.remove":
        if (!draft.tasks.some((task) => task.id === op.id)) return false;
        draft.tasks = draft.tasks.filter((t) => t.id !== op.id);
        break;
      case "seen":
        if (draft.seen[op.sessionID] === op.time) return false;
        draft.seen[op.sessionID] = op.time;
        break;
      case "finish":
        if (draft.finishes[op.sessionID] === op.time) return false;
        draft.finishes[op.sessionID] = op.time;
        break;
      case "supervision":
        if (
          equalRecordContent(
            draft.supervision?.[op.sessionID],
            op.value ?? undefined,
          )
        ) return false;
        draft.supervision ??= {};
        if (op.value) draft.supervision[op.sessionID] = op.value;
        else delete draft.supervision[op.sessionID];
        break;
      case "templates":
        if (equalRecordContent(draft.pathTemplates, op.values)) return false;
        draft.pathTemplates = op.values;
        break;
      case "discovery":
        if (
          equalRecordContent(draft.discovered, op.directories) &&
          equalRecordContent(draft.discoveryFailure, op.failure)
        ) return false;
        draft.discovered = op.directories;
        setDiscoveryFailure(draft, op.failure);
        break;
    }
    return true;
  };
  const paintTask = (table: ScopedTaskTable, task: TaskRecord): boolean => {
    const scope = currentScope?.() ?? taskScope;
    if (
      !table.tasks.some(({ id }) => id === task.id) && (
        !scope ||
        resolveDirectory(task.directory) !== resolveDirectory(scope)
      )
    ) return false;
    // Task answers may borrow the previous array, so don't mutate that identity.
    const saved = table.tasks;
    const before = saved.find((item) => item.id === task.id);
    if (equalRecordContent(before, task)) return true;
    const next = [...saved];
    const at = next.findIndex((t) => t.id === task.id);
    if (at < 0) next.push(task);
    else next[at] = task;
    next.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    table.tasks = next;
    if (scope === taskScope) current.inbox.tasks = next;
    return true;
  };
  const paintEntityReceipt = (
    key: string,
    value: EntityState | null,
    revision: number,
    selected?: true,
  ): boolean | undefined => {
    if (
      revision <= Math.max(
        baselineEntityVersion,
        entityVersions.get(key) ?? -1,
        entityReceipts.get(key)?.revision ?? -1,
      )
    ) return;
    entityReceipts.set(key, { revision, value, selected });
    return paintEntity(
      key,
      selected
        ? withCreditedWorkList(value, current.inbox.entities?.[key])
        : value,
    );
  };
  const publishEntityReceipts = (
    changed: string[],
    acceptedKeys: string[],
  ) => {
    if (changed.length) {
      advance();
      entityStates.observe(changed, "historical");
    } else if (!acceptedKeys.length || !entityStates.isStale) {
      return;
    }
    publish({
      baseline: false,
      entities: [...new Set([...changed, ...acceptedKeys])],
      projects: [],
      sessions: [],
      tasks: false,
      discovery: false,
    });
  };
  const selectedEntity = (
    frame: Extract<ServerFrame, { t: "inbox.selectedEntity" }>,
  ): void => {
    if (
      !acceptsSelectedEntityEpoch(
        frame.epoch,
        (currentViewEpoch ?? currentEpoch)?.(),
      ) ||
      (generation ?? entityReceiptGeneration ?? frame.generation) !==
        frame.generation
    ) return;
    entityReceiptGeneration = frame.generation;
    const key = entityKey("session", frame.sessionID);
    const changed = paintEntityReceipt(
      key,
      frame.value,
      frame.entityRevision,
      true,
    );
    publishEntityReceipts(
      changed ? [key] : [],
      frame.value !== null && changed !== undefined ? [key] : [],
    );
  };
  const lamps = (frame: Extract<ServerFrame, { t: "inbox.lamps" }>): void => {
    if (
      frame.epoch < (currentEpoch?.() ?? 0) ||
      (generation ?? entityReceiptGeneration ?? frame.generation) !==
        frame.generation
    ) return;
    entityReceiptGeneration = frame.generation;
    const changed: string[] = [];
    const acceptedKeys: string[] = [];
    for (const [key, value] of Object.entries(frame.entities)) {
      const painted = paintEntityReceipt(key, value, frame.entityRevision);
      if (painted === undefined) continue;
      acceptedKeys.push(key);
      if (painted) changed.push(key);
    }
    publishEntityReceipts(changed, acceptedKeys);
  };
  return {
    taskProjection(facts) {
      if (facts.generation !== generation) return false;
      let changed = false;
      const entities: string[] = [], accepted: string[] = [];
      for (const { key, value } of facts.entities) {
        const painted = paintEntityReceipt(key, value, facts.entityRevision);
        if (painted === undefined) continue;
        accepted.push(key);
        if (painted) entities.push(key);
      }
      // An accepted but unchanged value still proves its key fresh.
      const proven = entityStates.isStale ? accepted : entities;
      const scope = currentScope?.() ?? taskScope;
      const table = tableFor(scope);
      for (const task of facts.tasks) {
        if (
          !acceptTaskEvidence(table, task.id, facts.revision, {
            generation: facts.generation,
          })
        ) continue;
        if (!paintTask(table, task)) continue;
        table.receipts.set(task.id, { revision: facts.revision, task });
        changed = true;
      }
      if (changed || proven.length) {
        // Receipts can fill a scope before its first baseline; only a baseline
        // makes its list complete.
        if (changed) resolveTasks();
        advance();
        if (entities.length) entityStates.observe(entities, "historical");
        publish({
          baseline: false,
          projects: [],
          sessions: [],
          tasks: changed,
          entities: proven,
          discovery: false,
        });
      }
      return true;
    },
    projectTasks(directory) {
      void clock.state.revision;
      return resolvedTasks.get(directory)?.tasks;
    },
    tasksRevalidating(directory) {
      void clock.state.revision;
      const entry = resolvedTasks.get(directory);
      return !!entry && !entry.live;
    },
    seed(cached) {
      if (current.ready || generation !== undefined) return;
      current.inbox = serializableInbox({
        ...current.inbox,
        projects: reconcileKeyed(
          current.inbox.projects,
          [...cached.projects],
          (project) => project.directory,
        ),
        ...(cached.summaries
          ? {
            summaries: inboxRecords(current.inbox.summaries, cached.summaries),
          }
          : {}),
      });
      directoryIndex = undefined;
      if (cached.tasks) {
        const index = currentDirectoryIndex();
        const byProject = new Map<string, TaskRecord[]>();
        for (const task of cached.tasks) {
          const leaf = index.resolve(task.directory);
          const list = byProject.get(leaf) ?? [];
          list.push(task);
          byProject.set(leaf, list);
        }
        for (const [leaf, list] of byProject) {
          const table = tableFor(leaf);
          table.live = false;
          table.tasks = list.sort((a, b) =>
            a.order - b.order || a.id.localeCompare(b.id)
          );
        }
      }
      resolveTasks();
      advance();
      publish({
        baseline: false,
        projects: [
          ...new Set([
            ...cached.projects.map((p) => p.directory),
            ...Object.keys(cached.summaries ?? {}),
          ]),
        ],
        sessions: [],
        tasks: !!cached.tasks?.length,
        discovery: false,
      });
    },
    seedProjects(entries) {
      if (current.ready || generation !== undefined || !entries.length) return;
      const index = currentDirectoryIndex();
      const byLeaf = new Map<string, TaskRecord[]>();
      for (const entry of entries) {
        const leaf = index.resolve(entry.directory);
        const sorted = [...entry.tasks].sort((a, b) =>
          a.order - b.order || a.id.localeCompare(b.id)
        );
        byLeaf.set(leaf, sorted);
        const table = tableFor(leaf);
        table.live = false;
        table.tasks = reconcileKeyed(table.tasks, sorted, (task) => task.id);
      }
      resolveTasks();
      advance();
      publish({
        baseline: false,
        projects: [...byLeaf.keys()],
        sessions: [],
        tasks: true,
        discovery: false,
      });
    },
    seedProjectTasks(directory, tasks) {
      this.seedProjects!([{ directory, tasks }]);
    },
    clearSeed() {
      if (current.ready || generation !== undefined) return;
      choiceEpoch++;
      choices.clear();
      taskTables.clear();
      unscopedTasks.tasks = [];
      unscopedTasks.live = false;
      resetTaskTableEvidence(unscopedTasks);
      taskScope = undefined;
      resolvedTasks.clear();
      directoryIndex = undefined;
      current.inbox = serializableInbox({
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
      });
      advance();
      publish({
        baseline: true,
        projects: [],
        sessions: [],
        tasks: true,
        discovery: false,
      });
    },
    mergeProjectTasks(directory, tasks) {
      const incoming = new Map(tasks.map((task) => [task.id, task]));
      const index = currentDirectoryIndex();
      const leaf = index.resolve(directory);
      const isActiveScope = taskScope !== undefined &&
        index.resolve(taskScope) === leaf;
      const targetKey = isActiveScope
        ? taskScope!
        : !taskTables.has(directory) && directory !== leaf &&
            taskTables.has(leaf) && !taskTables.get(leaf)!.live
        ? leaf
        : directory;
      const hadAnswer = taskTables.has(targetKey);
      const table = tableFor(targetKey);
      const next: TaskRecord[] = [];
      for (const existing of table.tasks) {
        const sameProject = index.resolve(existing.directory) === leaf;
        if (!sameProject) {
          next.push(existing);
          continue;
        }
        const replacement = incoming.get(existing.id);
        const fenced = table.evidence.has(existing.id);
        if (fenced) {
          next.push(existing);
          incoming.delete(existing.id);
        } else if (replacement) {
          next.push(replacement);
          incoming.delete(existing.id);
        }
      }
      for (const task of incoming.values()) {
        if (!table.evidence.has(task.id)) next.push(task);
      }
      next.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
      const reconciled = reconcileKeyed(
        table.tasks,
        next,
        (task) => task.id,
      );
      const unchanged = equalRecordContent(table.tasks, reconciled);
      if (unchanged && hadAnswer) return;
      table.tasks = reconciled;
      if (isActiveScope) {
        current.inbox = serializableInbox({
          ...current.inbox,
          tasks: reconciled,
        });
      }
      resolveTasks();
      advance();
      publish({
        baseline: false,
        projects: [directory],
        sessions: [],
        tasks: true,
        discovery: false,
      });
    },
    invalidateProjectTasks,
    stop() {
      alive = false;
      listeners.clear();
      epoch++;
      recoveryController?.abort();
      recoveryController = undefined;
      recovering = undefined;
      entityStates.stop();
    },
    state,
    entities: entityStates,
    openedMarks,
    setOpened(sessionID, opened, title, task) {
      const intent = rpc.intent?.();
      const params = { sessionID, opened, ...(opened && task && { task }) };
      if (!intent) return rpc.call("sessions.opened", params);
      const capturedEpoch = choiceEpoch;
      const choice: Choice = {
        intent,
        opened,
        order: ++openOrder,
        baseSeq: sessionSeq(sessionID),
      };
      const prior = openQueues.get(sessionID) ?? Promise.resolve();
      const saved = prior.then(async () => {
        try {
          const result = await rpc.call("sessions.opened", params, {
            intent,
            facts: {
              actionLabel: opened ? "Opening session" : "Closing session",
              target: { sessionID, ...(title ? { label: title } : {}) },
            },
          });
          if (capturedEpoch !== choiceEpoch) return result;
          // A stale positive intent has no publication to wait for. Recovered
          // receipts take the same path as live results.
          if (opened && result === false) settle(sessionID, intent, false);
          else choice.saved = true;
          advance();
          return result;
        } catch (error) {
          if (capturedEpoch === choiceEpoch && settle(sessionID, intent)) {
            advance();
          }
          throw error;
        }
      });
      const tail = saved.then(() => {}, () => {});
      openQueues.set(sessionID, tail);
      void tail.finally(() => {
        if (openQueues.get(sessionID) === tail) openQueues.delete(sessionID);
      });
      const existing = choices.get(sessionID) ?? [];
      choices.set(sessionID, [...existing, choice]);
      advance();
      return saved;
    },
    subscribe: (listener) => clock.subscribe(() => listener(state)),
    observeChanges(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Atomic server-side promotion, suitable as createTabs' injected port. */
    promote(session: TabSession, options?: RequestOptions) {
      return rpc.call("tasks.promote", {
        sessionID: session.id,
        name: session.title || "Session",
      }, options);
    },
    receive(frame: ServerFrame): void {
      if (!alive) return;
      if (frame.t === "welcome") {
        epoch++;
        current.ready = false;
        invalidateProjectTasks();
        advance();
        recoveryController?.abort();
        recoveryController = undefined;
        generation = undefined;
        revision = -1;
        resetTaskEvidence();
        entityReceipts.clear();
        entityVersions.clear();
        baselineEntityVersion = -1;
        entityReceiptGeneration = undefined;
        summaryRevision = 0;
        settlementGeneration = undefined;
        settlementRevision = 0;
        recovering = undefined;
        observed = undefined;
        observedSummary = undefined;
      } else if (frame.t === "inbox.selectedEntity") {
        selectedEntity(frame);
      } else if (frame.t === "inbox.lamps") {
        lamps(frame);
      } else if (frame.t === "inbox.snapshot") {
        baseline(frame);
        if (
          observed && observed.generation === generation &&
          revision >= observed.revision
        ) {
          observed = undefined;
          recoveryController?.abort();
        }
      } else if (frame.t === "inbox.opened") {
        if (generation !== undefined && frame.generation !== generation) return;
        let changed = false;
        for (const { sessionID, request } of frame.echoes) {
          changed = settle(sessionID, request) || changed;
        }
        if (changed) advance();
        publish({
          baseline: false,
          openedEchoes: frame.echoes,
          projects: [],
          sessions: [],
          tasks: false,
          discovery: false,
        });
      } else if (frame.t === "inbox.settlement") {
        if (
          settlementGeneration !== undefined &&
            frame.generation !== settlementGeneration ||
          frame.revision <= settlementRevision
        ) return;
        settlementGeneration = frame.generation;
        settlementRevision = frame.revision;
        publish({
          baseline: false,
          settlements: frame.values,
          projects: [],
          sessions: [],
          tasks: false,
          discovery: false,
        });
      } else if (frame.t === "inbox.summaries") {
        if (
          frame.generation === generation && frame.revision <= summaryRevision
        ) return;
        if (
          frame.generation !== generation || frame.from !== summaryRevision ||
          frame.revision !==
            frame.from + frame.summaries.length + (frame.remove?.length ?? 0)
        ) {
          observedSummary = {
            generation: frame.generation,
            revision: frame.revision,
          };
          recover();
          return;
        }
        summaryRevision = frame.revision;
        const changed = new Set<string>();
        for (const summary of frame.summaries) {
          if (
            equalRecordContent(
              current.inbox.summaries?.[summary.directory],
              summary,
            )
          ) continue;
          (current.inbox.summaries ??= {})[summary.directory] = summary;
          changed.add(summary.directory);
        }
        for (const directory of frame.remove ?? []) {
          if (!current.inbox.summaries?.[directory]) continue;
          delete current.inbox.summaries?.[directory];
          changed.add(directory);
        }
        if (!changed.size) return;
        directoryIndex = undefined;
        resolveTasks();
        clock.update((draft) => {
          draft.revision++;
        });
        publish({
          baseline: false,
          projects: [...changed],
          sessions: [],
          tasks: false,
          discovery: false,
        });
      } else if (frame.t === "inbox.patch") {
        if (frame.generation === generation && frame.revision <= revision) {
          return;
        }
        if (
          frame.generation !== generation || frame.from !== revision ||
          frame.revision !== frame.from + frame.ops.length
        ) {
          observed = { generation: frame.generation, revision: frame.revision };
          recover();
          return;
        }
        revision = frame.revision;
        const content: InboxOp[] = [];
        const refreshedEntities = new Set<string>();
        let refreshEntityLink = false;
        for (const op of frame.ops) {
          if (op.op === "entity.upsert" || op.op === "entity.remove") {
            const key = op.op === "entity.upsert"
              ? entityKey(op.value.kind, op.value.id)
              : op.key;
            const stamp = frame.entityRevision ?? -1;
            const receipt = entityReceipts.get(key);
            if (receipt && receipt.revision > stamp) {
              if (
                receipt.selected && paintEntity(
                  key,
                  withCreditedWorkList(
                    receipt.value,
                    op.op === "entity.upsert" ? op.value : null,
                  ),
                )
              ) content.push(op);
              continue;
            }
            entityReceipts.delete(key);
            entityVersions.set(key, stamp);
            if (entityStates.isStale) {
              refreshEntityLink = true;
              refreshedEntities.add(key);
            }
          }
          if (op.op === "task.upsert" || op.op === "task.remove") {
            const id = op.op === "task.upsert" ? op.task.id : op.id;
            if (
              !acceptTaskEvidence(
                activeTaskTable(),
                id,
                frame.taskRevision ?? -1,
                {
                  generation: frame.generation,
                  cut: frame.revision,
                },
              )
            ) continue;
          }
          if (apply(current.inbox, op)) content.push(op);
        }
        if (!content.length) {
          if (refreshEntityLink) {
            publish({
              baseline: false,
              entities: [...refreshedEntities],
              projects: [],
              sessions: [],
              tasks: false,
              discovery: false,
            });
          }
          return;
        }
        if (
          content.some((op) =>
            op.op === "task.upsert" || op.op === "task.remove"
          )
        ) {
          activeTaskTable().tasks = current.inbox.tasks;
          if (taskScope !== undefined && taskScope === currentScope?.()) {
            answerTasks(taskScope);
          } else resolveTasks();
        }
        advance();
        const projects = new Set<string>(),
          sessions = new Set<string>(),
          entities = new Set<string>();
        let tasks = false, discovery = false;
        for (const op of content) {
          switch (op.op) {
            case "entity.upsert":
              entities.add(entityKey(op.value.kind, op.value.id));
              break;
            case "entity.remove":
              entities.add(op.key);
              break;
            case "project.upsert":
              projects.add(op.project.directory);
              break;
            case "project.remove":
              projects.add(op.directory);
              break;
            case "seen":
            case "finish":
            case "supervision":
              sessions.add(op.sessionID);
              break;
            case "task.upsert":
            case "task.remove":
              tasks = true;
              break;
            case "discovery":
              discovery = true;
              break;
            case "templates":
              break;
            default: {
              const unhandled: never = op;
              throw new Error(
                `Unhandled inbox operation: ${JSON.stringify(unhandled)}`,
              );
            }
          }
        }
        if (entities.size) {
          // Newly admitted facts are known state, never a live transition.
          entityStates.observe(
            [...entities],
            frame.admitted ? "historical" : "live",
          );
        }
        publish({
          baseline: false,
          ...(entities.size || refreshEntityLink
            ? { entities: [...new Set([...entities, ...refreshedEntities])] }
            : {}),
          ...(frame.admitted ? { admitted: true } : {}),
          projects: [...projects],
          sessions: [...sessions],
          tasks,
          discovery,
        });
      }
    },
    async openProject(directory: string): Promise<void> {
      await rpc.call("projects.visit", { directory });
    },
    async acknowledgeView(input): Promise<boolean> {
      if (input.visit && input.directory) {
        try {
          await rpc.call(
            "projects.visit",
            { directory: input.directory },
            input.options,
          );
        } catch (error) {
          reportDiagnostic(report, error);
        }
      }
      const key = entityKey("session", input.sessionID);
      const fresh = entityFresh(entityStates, key);
      const value = fresh ? entityStates.get(key) : undefined;
      const terminal = value
        ? (input.terminal ?? value.terminal ?? 0)
        : (input.terminal ?? 0);
      const unseen = value
        ? (input.unseen ?? ((value.counts.unseen ?? 0) > 0))
        : input.unseen === true;
      const canAckFinish = input.focused && input.visible && fresh && unseen &&
        terminal > 0;
      if (canAckFinish) {
        const runID = value
          ? (value.terminal === terminal ? value.runID : input.runID)
          : input.runID;
        await rpc.call("sessions.seen", {
          sessionID: input.sessionID,
          terminal,
          ...(runID ? { runID } : {}),
        }, input.options);
        return true;
      }
      if (input.visit) {
        // Always save viewed state on session open with terminal: 0 so
        // viewed-save receipts complete without clearing an unseen finish.
        await rpc.call("sessions.seen", {
          sessionID: input.sessionID,
          terminal: 0,
        }, input.options);
      }
      return false;
    },
    async openSession(
      sessionID: string,
      directory: string,
      terminal?: number,
      policy?: {
        focused?: boolean;
        visible?: boolean;
        unseen?: boolean;
        runID?: string;
      },
    ): Promise<boolean> {
      return await this.acknowledgeView!({
        sessionID,
        directory,
        terminal,
        runID: policy?.runID,
        unseen: policy?.unseen,
        focused: policy?.focused ?? true,
        visible: policy?.visible ?? true,
        visit: true,
      });
    },
    acknowledge,
    async clearAttention(scope: AcknowledgeScope, signal?: AbortSignal) {
      const acknowledged = await acknowledge(scope, {
        signal,
      });
      await awaitAcknowledged(
        entityStates,
        acknowledged,
        signal ?? AbortSignal.timeout(75_000),
      );
    },
    visit(directory: string, options?: RequestOptions) {
      return rpc.call("projects.visit", { directory, active: true }, options);
    },
    acknowledgeIfUnseen(
      sessionID: string,
      options?: RequestOptions,
      displayed?: number,
    ) {
      const target = unseenSessionFinish(entityStates, sessionID);
      if (
        !target || displayed !== undefined && target.terminal !== displayed
      ) return Promise.resolve(undefined);
      return rpc.call("sessions.seen", target, options);
    },
    /** Wrap approve/answer/interrupt so every successful action resets visits
     * and acknowledges any unseen finish on the acted-upon session. */
    async act<T>(
      directory: string,
      action: () => Promise<T>,
      options?: RequestOptions,
      sessionID?: string,
    ): Promise<T> {
      const result = await action();
      // The successful action is settled independently of its bookkeeping read/write.
      // A lost visit receipt must not keep an already-sent draft looking unsent.
      void this.visit(directory, options)
        .catch((error) => reportDiagnostic(report, error));
      if (sessionID) {
        const seenOptions = options?.signal
          ? { signal: options.signal }
          : undefined;
        void this.acknowledgeIfUnseen(sessionID, seenOptions)
          .catch((error) => reportDiagnostic(report, error));
      }
      return result;
    },
  };
}
