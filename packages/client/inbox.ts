// SPDX-License-Identifier: LGPL-3.0-only
import { projectTree } from "./project-tree.ts";
import {
  createEntityStateStore,
  type EntityStateStore,
  mergeObservedEntityKeys,
} from "./entity-state.ts";
import { entityKey, FailureCause, inboxSnapshotRecord } from "@otk/protocol";
import type {
  AcknowledgedSessions,
  AcknowledgeScope,
  ComposerLinkState,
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

export type InboxBaselineDecision =
  | { accept: false }
  | { accept: true; applySummaries: boolean };

/** Decide whether an InboxBaseline advances or matches the current generation
 * and patch revision, and whether its summaries are at least as fresh as
 * already-applied `inbox.summaries` frames. Used identically by `baseline()`
 * and `recover()`. */
export function evaluateInboxBaseline(input: {
  currentGeneration?: string;
  currentRevision: number;
  currentSummaryRevision: number;
  incomingGeneration: string;
  incomingRevision: number;
  incomingSummaryRevision?: number;
  observed?: { generation: string; revision: number };
  observedSummary?: { generation: string; revision: number };
}): InboxBaselineDecision {
  if (
    input.currentGeneration !== undefined &&
    input.incomingGeneration !== input.currentGeneration
  ) {
    return { accept: false };
  }
  if (
    input.incomingGeneration === input.currentGeneration &&
    input.incomingRevision < input.currentRevision
  ) {
    return { accept: false };
  }
  if (
    input.observed?.generation === input.incomingGeneration &&
    input.observed.revision > input.incomingRevision
  ) {
    return { accept: false };
  }
  const incomingSummary = input.incomingSummaryRevision ?? 0;
  if (
    input.observedSummary?.generation === input.incomingGeneration &&
    input.observedSummary.revision > incomingSummary
  ) {
    return { accept: false };
  }
  const applySummaries = input.incomingGeneration !== input.currentGeneration ||
    incomingSummary >= input.currentSummaryRevision;
  return { accept: true, applySummaries };
}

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

/** Only the opened projection can supersede a provisional tab choice. */
export function sameOpenedProjection(
  a: Pick<EntityState, "opened" | "openedAt"> | undefined,
  b: Pick<EntityState, "opened" | "openedAt"> | undefined,
): boolean {
  return !!a?.opened === !!b?.opened && a?.openedAt === b?.openedAt;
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
  unsentDrafts?: number;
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
  const hasSessions = (directory: string, sessions: readonly IndexMetadata[]) =>
    inbox.summaries?.[directory]?.hasSessions ??
      ((inbox.summaries?.[directory]?.sessionCount ?? 0) > 0 ||
        sessions.some((entry) => !entry.deleted));
  const stateFor = (directory: string) =>
    inbox.entities?.[entityKey("project", directory)];
  const tracked = [...records.values()].filter((project) =>
    project.added || project.inactive ||
    inbox.discovered?.includes(project.directory) ||
    (stateFor(project.directory)?.dependencies ?? 0) > 0 ||
    (stateFor(project.directory)?.unsentDrafts ?? 0) > 0 ||
    hasSessions(
      project.directory,
      entries.filter((entry) => entry.directory === project.directory),
    )
  ).map(
    (project) => {
      const entity = stateFor(project.directory);
      const status = entity?.state ?? "none";
      const timerStatus: ProjectStatus =
        status === "dependencies" && !(entity?.dependencies ?? 0) &&
          (entity?.unsentDrafts ?? 0) > 0
          ? "none"
          : status;
      return {
        ...project,
        source: "tracked" as const,
        status,
        unread: (entity?.counts.unseen ?? 0) > 0,
        timer: sidebarTimer(
          timerStatus,
          entity?.stateSince,
          now,
          "project",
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
      (summary.hasSessions || stateFor(summary.directory)?.dependencies ||
        stateFor(summary.directory)?.unsentDrafts) &&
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
    const timerStatus: ProjectStatus =
      status === "dependencies" && !(entity?.dependencies ?? 0) &&
        (entity?.unsentDrafts ?? 0) > 0
        ? "none"
        : status;
    return {
      directory,
      source: "index",
      added: false,
      inactive: false,
      lastVisit: 0,
      status,
      timer: sidebarTimer(
        timerStatus,
        entity?.stateSince,
        now,
        "project",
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
      const archived = summary?.archived === true;
      const entity = stateFor(row.directory);
      const parent = summary?.topology?.parentDirectory;
      const parentRecord = parent ? records.get(parent) : undefined;
      const placement = placeProjectRow({
        lifecycle: summary,
        status: row.status,
        dependencies: entity?.dependencies,
        liveWork: entity?.liveWork,
        inactive: row.inactive,
        policy: row.policy,
        parentInactive: !!parentRecord?.inactive,
        added: row.added,
        hasSessions: indexed.has(row.directory) || hasSessions(
          row.directory,
          entries.filter((entry) => entry.directory === row.directory),
        ),
      });
      return {
        ...row,
        ...placement,
        dependencies: entity?.dependencies,
        unsentDrafts: entity?.unsentDrafts,
        unseenCount: entity?.counts.unseen ?? null,
        archived,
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
  /** True when a committed projects.add record was admitted locally. */
  projectAdmitted?: boolean;
  projects: readonly string[];
  sessions: readonly string[];
  tasks: boolean;
  discovery: boolean;
}
export interface InboxModel {
  stop(): void;
  state: InboxState;
  /** True once live server project records have been confirmed for this principal
   * (via inbox.snapshot or a committed projects.add reply), surviving reconnect
   * welcome frames until clearSeed/stop. */
  readonly projectsConfirmed?: boolean;
  /** Immediately admit a committed ProjectRecord returned by projects.add. */
  admitProject?(project: ProjectRecord): void;
  /** Last accepted or retained task answer for this project. */
  projectTasks(directory: string): TaskRecord[] | undefined;
  /** Deduplicated union of live inbox tasks and retained per-project tasks. */
  allTasks?(): readonly TaskRecord[];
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
    entries: readonly {
      directory: string;
      tasks: readonly TaskRecord[];
      openedSessions?: Readonly<Record<string, number | null>>;
    }[],
  ): void;
  /** Clear pre-live cached seed (e.g., on principal switch before live baseline). */
  clearSeed?(): void;
  /** Merge background-hydrated project tasks without overwriting fenced live rows. */
  mergeProjectTasks?(directory: string, tasks: readonly TaskRecord[]): void;
  /** True when the live baseline currently owns this directory's task scope. */
  hasLiveTaskScope?(directory: string): boolean;
  /** Merge cached or fast-path opened session marks for a project before its live inbox.snapshot lands. */
  mergeProjectOpenedMarks?(
    directory: string,
    opened: Readonly<Record<string, number | null>>,
    options?: { source?: "cached" | "live" },
  ): void;
  taskProjection(
    facts: import("@otk/protocol").TaskProjectionReceipt["inbox"],
  ): boolean;
  invalidateProjectTasks(): void;
  /** Presentation view of the entity replica: receipt times and transitions. */
  readonly entities: EntityStateStore;
  subscribe(listener: (state: InboxState) => void): () => void;
  observeChanges(listener: (changes: InboxChanges) => void): () => void;
  receive(frame: ServerFrame): void;
  openedMarks(directory?: string): ReadonlyMap<string, OpenedMark>;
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
  ): Promise<void>;
  acknowledge(
    scope: AcknowledgeScope,
    options?: RequestOptions,
  ): Promise<AcknowledgedSessions>;
  clearAttention(scope: AcknowledgeScope, signal?: AbortSignal): Promise<void>;
  visit(directory: string, options?: RequestOptions): Promise<unknown>;
  /** Acknowledge the session's current unseen finish, if any. */
  acknowledgeIfUnseen(
    sessionID: string,
    options?: RequestOptions,
  ): Promise<unknown>;
  act<T>(
    directory: string,
    action: () => Promise<T>,
    options?: RequestOptions,
    sessionID?: string,
  ): Promise<T>;
}

/** Authoritative unseen finish target for a session (`counts.unseen > 0`). */
export function unseenSessionFinish(
  entities: Pick<EntityStateStore, "get">,
  sessionID: string,
): { sessionID: string; terminal: number; runID?: string } | undefined {
  const value = entities.get(entityKey("session", sessionID));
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

/** Collect opened session marks from a live entity snapshot (`sessionID -> openedAt`). */
export function collectOpenedSessionMarks(
  entities: Readonly<Record<string, EntityState>> | undefined,
): Record<string, number | null> {
  const result: Record<string, number | null> = {};
  if (!entities) return result;
  for (const value of Object.values(entities)) {
    if (value.kind === "session" && value.opened) {
      result[value.id] = value.openedAt ?? null;
    }
  }
  return result;
}

/** Convert persisted/wire `sessionID -> openedAt | null` records to an `OpenedMark` map. */
export function openedMarkMap(
  record: Readonly<Record<string, number | null>> | undefined,
): Map<string, OpenedMark> {
  const map = new Map<string, OpenedMark>();
  if (!record) return map;
  for (const [id, openedAt] of Object.entries(record)) {
    map.set(id, openedAt === null ? {} : { openedAt });
  }
  return map;
}

/** Seed an opened-marks map from retained/cached per-project marks for projects
 * whose live `inbox.snapshot` has not yet replaced them, respecting any live
 * entity that explicitly reports `opened !== true`. */
export function mergeRetainedOpenedMarks(input: {
  retained: ReadonlyMap<string, ReadonlyMap<string, OpenedMark>>;
  liveScope: string | undefined;
  targetLeaf?: string;
  entities: Readonly<Record<string, EntityState>> | undefined;
}): Map<string, OpenedMark> {
  const marks = new Map<string, OpenedMark>();
  const addScope = (
    scope: string,
    entries: ReadonlyMap<string, OpenedMark>,
  ) => {
    if (input.liveScope !== undefined && scope === input.liveScope) return;
    for (const [id, mark] of entries) {
      const live = input.entities?.[entityKey("session", id)];
      if (live && !live.opened) continue;
      marks.set(id, mark);
    }
  };
  if (input.targetLeaf !== undefined) {
    const entries = input.retained.get(input.targetLeaf);
    if (entries) addScope(input.targetLeaf, entries);
  } else {
    for (const [scope, entries] of input.retained) addScope(scope, entries);
  }
  return marks;
}
/** Determine the single project directory whose task list an InboxBaseline
 * authoritatively replaces. `taskDirectory: null` is explicitly unscoped and
 * must never be attributed to `currentScope`. */
export function resolveInboxBaselineTaskScope(input: {
  taskDirectory?: string | null;
  epoch?: number;
  currentEpoch: number;
  currentScope?: string;
}): string | undefined {
  if (input.taskDirectory === null) return undefined;
  if (typeof input.taskDirectory === "string") {
    return input.epoch === undefined || input.epoch >= input.currentEpoch
      ? input.taskDirectory
      : undefined;
  }
  return input.epoch !== undefined && input.epoch >= input.currentEpoch
    ? input.currentScope
    : undefined;
}

/** Guard merging cached or fast-path opened session marks so stale cache reads
 * never overwrite live-answered or live-recorded project marks. */
export function canMergeProjectOpenedMarks(input: {
  hasLiveTasks: boolean;
  hasLiveOpened: boolean;
  source: "cached" | "live";
}): boolean {
  if (input.hasLiveTasks) return false;
  if (input.source === "cached" && input.hasLiveOpened) return false;
  return true;
}

/** Delete every key in `map` whose canonical directory resolves to `scope`'s
 * canonical leaf, eliminating Map insertion-order alias shadowing. */
export function deleteCanonicalTaskAnswer(
  map: Map<string, TaskRecord[]>,
  scope: string,
  resolve: (directory: string) => string,
): string {
  const leaf = resolve(scope);
  for (const key of [...map.keys()]) {
    if (resolve(key) === leaf) map.delete(key);
  }
  return leaf;
}

/** Delete every key in `map` resolving to `scope`'s canonical leaf, then store
 * `tasks` under the raw `scope` key so later summary rekeys continue to follow
 * the original scope (see inbox-patches_test.ts). */
export function setCanonicalTaskAnswer(
  map: Map<string, TaskRecord[]>,
  scope: string,
  tasks: TaskRecord[],
  resolve: (directory: string) => string,
): string {
  const leaf = deleteCanonicalTaskAnswer(map, scope, resolve);
  map.set(scope, tasks);
  return leaf;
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
  const resolve = (directory: string) => index.resolve(directory);
  for (const [scope, tasks] of live) {
    setCanonicalTaskAnswer(retained, scope, tasks, resolve);
  }
}

/** True when an inbox.patch frame mutates project membership or discovery roster. */
export function inboxPatchChangesRoster(frame: ServerFrame): boolean {
  return frame.t === "inbox.patch" &&
    frame.ops.some((op) =>
      op.op === "project.upsert" || op.op === "project.remove" ||
      op.op === "discovery"
    );
}

/** Stream frames on `inbox.entities` are strictly FIFO per socket; accept
 * monotonic revisions (`>=`) against the unified floor
 * `Math.max(entityStreamRevision, entityBaselineRevision)` so same-revision
 * lease/selection frames apply while stale out-of-order WS frames can never
 * regress a newer HTTP `inbox.get` baseline or newer stream cut. */
export function acceptEntityStreamRevision(
  currentEntityFloor: number,
  incomingRevision: number,
): boolean {
  return incomingRevision >= currentEntityFloor;
}

/** Single per-key entity revision fence shared by `inbox.entities` (`>=`)
 * and out-of-band `taskProjection` receipts (`>`). */
export function acceptEntityKeyRevision(input: {
  floor: number;
  incoming: number;
  mode: "stream" | "receipt";
}): boolean {
  return input.mode === "receipt"
    ? input.incoming > input.floor
    : input.incoming >= input.floor;
}

/** Gate selection-scoped metadata (`composerLink`, `taskKey`) without
 * dropping connection-wide entity state. Exact view-epoch match when the
 * caller supplies `currentViewEpoch`; monotonic fallback otherwise. */
export function acceptsSelectionEpoch(
  frameEpoch: number,
  currentViewEpoch: number | undefined,
  appliedSelectionEpoch: number,
): boolean {
  return currentViewEpoch !== undefined
    ? frameEpoch === currentViewEpoch
    : frameEpoch >= appliedSelectionEpoch;
}

/** Apply or strip selection-scoped `composerLink` / `taskKey` on a session
 * entity from the socket's active selection without mutating unrelated keys. */
export function applySelectionToEntity(
  entity: EntityState,
  selection:
    | {
      sessionID: string;
      composerLink?: ComposerLinkState;
      taskKey?: string;
    }
    | undefined,
  manageSelection: boolean,
): EntityState {
  if (!manageSelection || entity.kind !== "session") return entity;
  const { composerLink: _c, taskKey: _t, ...pure } = entity;
  if (!selection || entity.id !== selection.sessionID) {
    return entity.composerLink === undefined && entity.taskKey === undefined
      ? entity
      : pure;
  }
  return {
    ...pure,
    ...(selection.composerLink !== undefined
      ? { composerLink: selection.composerLink }
      : {}),
    ...(selection.taskKey !== undefined ? { taskKey: selection.taskKey } : {}),
  };
}

/** Only attribute an opened session entity to `taskScope` when `taskScope`
 * still matches the active project scope (never during a directory switch
 * before the new directory's `inbox.snapshot` updates `taskScope`). */
export function canRecordOpenedInScope(
  taskScope: string | undefined,
  activeScope: string | undefined,
  resolve: (directory: string) => string,
): boolean {
  if (!taskScope) return false;
  if (activeScope === undefined) return true;
  return resolve(taskScope) === resolve(activeScope);
}

export interface EntityOverlayContext {
  readonly inbox: InboxSnapshot;
  readonly tasks: readonly TaskRecord[];
}
export interface EntityOverlaySource {
  counts(): ReadonlyMap<string, number> | undefined;
  recompute?(context: EntityOverlayContext): readonly string[];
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
  entityOverlay?:
    | (() => ReadonlyMap<string, number> | undefined)
    | EntityOverlaySource,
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
  const retainedTaskAnswers = new Map<string, TaskRecord[]>();
  const retainedOpenedMarks = new Map<string, Map<string, OpenedMark>>();
  const liveOpenedScopes = new Set<string>();
  const taskAnswers = new Map<string, TaskRecord[]>();
  const liveProjectTasks = new Map<string, TaskRecord[]>();
  const projectTasks = new Map<string, TaskRecord[]>();
  let directoryIndex: ProjectDirectoryIndex | undefined;
  const currentDirectoryIndex = (): ProjectDirectoryIndex =>
    directoryIndex ??= createProjectDirectoryIndex(
      current.inbox.summaries ?? {},
    );
  const resolveDirectory = (directory: string, repoID?: string): string =>
    currentDirectoryIndex().resolve(directory, repoID);
  let taskScope: string | undefined;
  const resolveTasks = () => {
    projectTasks.clear();
    liveProjectTasks.clear();
    const index = currentDirectoryIndex();
    for (const [scope, tasks] of retainedTaskAnswers) {
      const leaf = index.resolve(scope);
      const existing = projectTasks.get(leaf);
      if (!existing) {
        projectTasks.set(leaf, tasks);
      } else if (tasks.length) {
        const byID = new Map(existing.map((task) => [task.id, task]));
        for (const task of tasks) byID.set(task.id, task);
        projectTasks.set(
          leaf,
          [...byID.values()].sort((a, b) =>
            a.order - b.order || a.id.localeCompare(b.id)
          ),
        );
      }
    }
    for (const [scope, tasks] of taskAnswers) {
      const leaf = index.resolve(scope);
      liveProjectTasks.set(leaf, tasks);
      projectTasks.set(leaf, tasks);
    }
  };
  const answerTasks = (scope: string, tasks?: TaskRecord[]) => {
    const leaf = resolveDirectory(scope);
    const existingIDs = new Set(
      (liveProjectTasks.get(leaf) ?? projectTasks.get(leaf) ?? []).map((t) =>
        t.id
      ),
    );
    deleteCanonicalTaskAnswer(
      retainedTaskAnswers,
      scope,
      resolveDirectory,
    );
    setCanonicalTaskAnswer(
      taskAnswers,
      scope,
      tasks ??
        current.inbox.tasks.filter((task) =>
          resolveDirectory(task.directory) === leaf ||
          existingIDs.has(task.id)
        ),
      resolveDirectory,
    );
    resolveTasks();
  };
  const advance = () => {
    reconcileOpenedChoices();
    clock.update((draft) => draft.revision++);
  };
  const invalidateProjectTasks = () => {
    taskScope = undefined;
    if (!taskAnswers.size) return;
    retainProjectTasks(
      retainedTaskAnswers,
      taskAnswers,
      currentDirectoryIndex(),
    );
    taskAnswers.clear();
    resolveTasks();
    advance();
  };
  const readOverlay = typeof entityOverlay === "function"
    ? entityOverlay
    : () => entityOverlay?.counts();
  const currentAllTasks = (): readonly TaskRecord[] => {
    const byID = new Map<string, TaskRecord>();
    for (const list of projectTasks.values()) {
      for (const task of list) byID.set(task.id, task);
    }
    for (const task of current.inbox.tasks) byID.set(task.id, task);
    return [...byID.values()];
  };
  const recomputeOverlay = (): readonly string[] =>
    typeof entityOverlay === "object" && entityOverlay?.recompute
      ? entityOverlay.recompute({
        inbox: current.inbox,
        tasks: currentAllTasks(),
      })
      : [];
  const entityStates = createEntityStateStore({
    read: () => current.inbox.entities,
    overlay: readOverlay,
    factory,
    connected,
  });
  type Choice = {
    intent: ClientIntent;
    opened: boolean;
    order: number;
    epoch: number;
    /** The accepted server row before this provisional change. */
    base: NonNullable<InboxSnapshot["entities"]>[string] | undefined;
    /** Earlier own Opens whose publications must not supersede this Close. */
    afterOpen?: Choice[];
    saved?: true;
  };
  const choices = new Map<string, Choice[]>();
  let openOrder = 0;
  let openQueue: Promise<unknown> = Promise.resolve();
  const openedEntity = (id: string) =>
    current.inbox.entities?.[entityKey("session", id)];
  function pendingOwnOpen(choice: Choice): boolean {
    return choice.afterOpen?.some((before) => before.epoch === epoch) ?? false;
  }
  function projectOpenedChoice(
    marks: Map<string, OpenedMark>,
    id: string,
    choice: Choice,
  ) {
    if (choice.opened) {
      if (!marks.has(id)) marks.set(id, { pendingOrder: choice.order });
    } else if (
      pendingOwnOpen(choice) ||
      sameOpenedProjection(openedEntity(id), choice.base)
    ) marks.delete(id);
  }
  const openedMarks = (directory?: string): ReadonlyMap<string, OpenedMark> => {
    void clock.state.revision;
    const liveScope = current.ready && taskScope
      ? resolveDirectory(taskScope)
      : undefined;
    const targetLeaf = directory !== undefined
      ? resolveDirectory(directory)
      : undefined;
    const marks = mergeRetainedOpenedMarks({
      retained: retainedOpenedMarks,
      liveScope,
      targetLeaf,
      entities: current.inbox.entities,
    });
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
    const settled = changes[at];
    for (const later of changes.slice(at + 1)) {
      const predecessors = later.afterOpen;
      if (!predecessors || !pendingOwnOpen(later)) continue;
      if (applied && settled.opened && settled.epoch === epoch) {
        later.base = openedEntity(id);
      }
      later.afterOpen = predecessors.filter((before) =>
        applied ? before.order > settled.order : before !== settled
      );
      if (!later.afterOpen.length) delete later.afterOpen;
    }
    // An applied write supersedes earlier choices. A no-op only retires itself.
    if (applied) changes.splice(0, at + 1);
    else changes.splice(at, 1);
    if (!changes.length) choices.delete(id);
    return true;
  };
  function reconcileOpenedChoices(): void {
    for (const [id, changes] of choices) {
      const accepted = openedEntity(id);
      for (const choice of [...changes]) {
        // A receipt can precede its new openedAt, and another Open's patch
        // cannot identify this write. Its exact echo rebases the later Close.
        // Reconnect retires this same-connection dependency.
        if (
          pendingOwnOpen(choice) ||
          (choice.opened &&
            changes.some((later) =>
              later.afterOpen?.includes(choice) && pendingOwnOpen(later)
            ))
        ) continue;
        // A receipt can precede the replica. Keep the provisional projection
        // only until the replica agrees or replaces its opened projection.
        if (
          choice.saved &&
          (!!accepted?.opened === choice.opened ||
            !sameOpenedProjection(accepted, choice.base))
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
  let projectsConfirmed = false;
  let taskGeneration: string | undefined;
  let baselineTaskRevision = -1;
  // Generation-scoped task fence shared by baselines, patches and receipts.
  const taskEvidence = new Map<
    string,
    { revision: number; cut?: number; receipt?: true }
  >();
  const taskReceipts = new Map<
    string,
    { revision: number; task: TaskRecord }
  >();
  function resetTaskEvidence(nextGeneration?: string): void {
    taskGeneration = nextGeneration;
    baselineTaskRevision = -1;
    taskEvidence.clear();
    taskReceipts.clear();
  }
  function acceptTaskEvidence(
    id: string,
    stamp: number,
    evidence: { generation: string; cut?: number },
  ): boolean {
    if (taskGeneration !== evidence.generation) {
      resetTaskEvidence(evidence.generation);
    }
    const before = taskEvidence.get(id);
    const floor = evidence.cut === undefined
      ? Math.max(before?.revision ?? -1, baselineTaskRevision)
      : (before?.revision ?? -1);
    if (evidence.cut === undefined ? stamp <= floor : stamp < floor) {
      return false;
    }
    taskEvidence.set(id, {
      revision: stamp,
      cut: evidence.cut === undefined
        ? before?.cut
        : Math.max(before?.cut ?? -1, evidence.cut),
      ...(evidence.cut === undefined ? { receipt: true as const } : {}),
    });
    if (evidence.cut !== undefined) taskReceipts.delete(id);
    return true;
  }
  let entityGeneration: string | undefined;
  let entityBaselineRevision = -1;
  let entityStreamRevision = -1;
  const entityKeyRevisions = new Map<string, number>();
  let activeSelection:
    | {
      sessionID: string;
      composerLink?: ComposerLinkState;
      taskKey?: string;
    }
    | undefined;
  let selectionEpoch = -1;
  let selectionManaged = false;
  function resetEntityFence(nextGeneration?: string): void {
    entityGeneration = nextGeneration;
    entityBaselineRevision = -1;
    entityStreamRevision = -1;
    entityKeyRevisions.clear();
    activeSelection = undefined;
    selectionEpoch = -1;
    selectionManaged = false;
  }
  const recordScopeOpened = (scope: string) => {
    const leaf = resolveDirectory(scope);
    const marks = openedMarkMap(
      collectOpenedSessionMarks(current.inbox.entities),
    );
    retainedOpenedMarks.set(leaf, marks);
    liveOpenedScopes.add(leaf);
  };
  const syncRetainedSessionOpened = (
    value: NonNullable<InboxSnapshot["entities"]>[string],
  ) => {
    if (value.kind !== "session") return;
    if (value.opened) {
      if (
        !canRecordOpenedInScope(taskScope, currentScope?.(), resolveDirectory)
      ) return;
      const leaf = resolveDirectory(taskScope!);
      let map = retainedOpenedMarks.get(leaf);
      if (!map) retainedOpenedMarks.set(leaf, map = new Map());
      map.set(
        value.id,
        value.openedAt === undefined ? {} : {
          openedAt: value.openedAt,
        },
      );
    } else {
      for (const map of retainedOpenedMarks.values()) map.delete(value.id);
    }
  };
  function paintEntity(
    key: string,
    value: NonNullable<InboxSnapshot["entities"]>[string] | null,
  ) {
    if (value) syncRetainedSessionOpened(value);
    if (equalRecordContent(current.inbox.entities?.[key], value ?? undefined)) {
      return false;
    }
    if (value) (current.inbox.entities ??= {})[key] = value;
    else delete current.inbox.entities?.[key];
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
    const decision = evaluateInboxBaseline({
      currentGeneration: generation,
      currentRevision: revision,
      currentSummaryRevision: summaryRevision,
      incomingGeneration: value.generation,
      incomingRevision: value.revision,
      incomingSummaryRevision: value.summaryRevision,
    });
    if (!decision.accept) return;
    const previous = current.inbox, ready = current.ready, scope = taskScope;
    if (entityGeneration && entityGeneration !== value.generation) {
      resetEntityFence(value.generation);
    } else {
      entityGeneration = value.generation;
    }
    if (settlementGeneration !== value.generation) settlementRevision = 0;
    settlementGeneration = value.generation;
    generation = value.generation;
    revision = value.revision;
    if (decision.applySummaries) {
      summaryRevision = value.summaryRevision ?? 0;
    }
    const {
      summaries: incomingSummaries,
      entities: incomingEntities,
      ...incomingInbox
    } = value.inbox;
    const nextSummaries = decision.applySummaries
      ? (incomingSummaries
        ? inboxRecords(previous.summaries, incomingSummaries)
        : undefined)
      : previous.summaries;
    const nextDirIndex = createProjectDirectoryIndex(nextSummaries ?? {});
    if (taskGeneration !== value.generation) {
      resetTaskEvidence(value.generation);
    }
    const baseTaskStamp = value.taskRevision ?? -1;
    const taskCut = { generation: value.generation, cut: value.revision };
    const incomingTasks = new Map(value.inbox.tasks.map((t) => [t.id, t]));
    const nextTasks: TaskRecord[] = [];
    if (value.taskDirectory === null) {
      // Unscoped view snapshots carry zero task-removal proof: preserve
      // existing tasks without advancing baselineTaskRevision or tombstoning.
      for (const task of value.inbox.tasks) {
        const accepted = acceptTaskEvidence(task.id, baseTaskStamp, taskCut);
        const protectedReceipt = !accepted
          ? taskReceipts.get(task.id)
          : undefined;
        nextTasks.push(protectedReceipt ? protectedReceipt.task : task);
      }
      for (const prev of current.inbox.tasks) {
        if (incomingTasks.has(prev.id)) continue;
        const protectedReceipt = taskReceipts.get(prev.id);
        nextTasks.push(protectedReceipt ? protectedReceipt.task : prev);
      }
      for (const [id, receipt] of taskReceipts) {
        if (!nextTasks.some((t) => t.id === id)) {
          nextTasks.push(receipt.task);
        }
      }
    } else if (typeof value.taskDirectory === "string") {
      const scopeLeaf = nextDirIndex.resolve(value.taskDirectory);
      baselineTaskRevision = Math.max(baselineTaskRevision, baseTaskStamp);
      for (const task of value.inbox.tasks) {
        const accepted = acceptTaskEvidence(task.id, baseTaskStamp, taskCut);
        const protectedReceipt = !accepted
          ? taskReceipts.get(task.id)
          : undefined;
        nextTasks.push(protectedReceipt ? protectedReceipt.task : task);
      }
      for (const prev of current.inbox.tasks) {
        if (incomingTasks.has(prev.id)) continue;
        if (nextDirIndex.resolve(prev.directory) !== scopeLeaf) {
          const protectedReceipt = taskReceipts.get(prev.id);
          nextTasks.push(protectedReceipt ? protectedReceipt.task : prev);
          continue;
        }
        if (!acceptTaskEvidence(prev.id, baseTaskStamp, taskCut)) {
          const protectedReceipt = taskReceipts.get(prev.id);
          nextTasks.push(protectedReceipt ? protectedReceipt.task : prev);
        }
      }
      for (const [id, receipt] of taskReceipts) {
        const inScope =
          nextDirIndex.resolve(receipt.task.directory) === scopeLeaf ||
          incomingTasks.has(id);
        if (inScope && receipt.revision <= baseTaskStamp) {
          taskReceipts.delete(id);
        } else if (!nextTasks.some((t) => t.id === id)) {
          nextTasks.push(receipt.task);
        }
      }
    } else {
      baselineTaskRevision = Math.max(baselineTaskRevision, baseTaskStamp);
      for (const task of value.inbox.tasks) {
        const accepted = acceptTaskEvidence(task.id, baseTaskStamp, taskCut);
        const protectedReceipt = !accepted
          ? taskReceipts.get(task.id)
          : undefined;
        nextTasks.push(protectedReceipt ? protectedReceipt.task : task);
      }
      for (const prev of current.inbox.tasks) {
        if (incomingTasks.has(prev.id)) continue;
        if (!acceptTaskEvidence(prev.id, baseTaskStamp, taskCut)) {
          const protectedReceipt = taskReceipts.get(prev.id);
          nextTasks.push(protectedReceipt ? protectedReceipt.task : prev);
        }
      }
      for (const [id, receipt] of taskReceipts) {
        if (receipt.revision <= baseTaskStamp) {
          taskReceipts.delete(id);
        } else if (!nextTasks.some((t) => t.id === id)) {
          nextTasks.push(receipt.task);
        }
      }
    }
    const entityFloor = Math.max(entityBaselineRevision, entityStreamRevision);
    const shouldApplyEntities =
      (value.entityRevision === undefined && entityStreamRevision < 0) ||
      (value.entityRevision !== undefined &&
        value.entityRevision > entityFloor);
    let nextEntities: Record<string, EntityState> | undefined =
      previous.entities;
    if (shouldApplyEntities) {
      const baselineRev = value.entityRevision ?? -1;
      const merged: Record<string, EntityState> = {};
      let hasEntries = incomingEntities !== undefined;
      for (const [key, existing] of Object.entries(previous.entities ?? {})) {
        if ((entityKeyRevisions.get(key) ?? -1) > baselineRev) {
          merged[key] = existing;
          hasEntries = true;
        }
      }
      for (const [key, val] of Object.entries(incomingEntities ?? {})) {
        if ((entityKeyRevisions.get(key) ?? -1) > baselineRev) continue;
        const decorated = applySelectionToEntity(
          val,
          activeSelection,
          selectionManaged,
        );
        const prev = previous.entities?.[key];
        merged[key] = prev && equalRecordContent(prev, decorated)
          ? prev
          : decorated;
      }
      nextEntities = hasEntries ? merged : undefined;
      if (value.entityRevision !== undefined) {
        entityBaselineRevision = value.entityRevision;
        entityStreamRevision = Math.max(
          entityStreamRevision,
          value.entityRevision,
        );
        for (const [key, rev] of entityKeyRevisions) {
          if (rev <= entityBaselineRevision) entityKeyRevisions.delete(key);
        }
      }
    }
    const next: InboxSnapshot = {
      ...incomingInbox,
      projects: reconcileKeyed(current.inbox.projects, [
        ...value.inbox.projects,
      ], (project) => project.directory),
      tasks: reconcileKeyed(
        current.inbox.tasks,
        nextTasks,
        (task) => task.id,
      ),
      seen: { ...value.inbox.seen },
      finishes: { ...value.inbox.finishes },
      ...(nextSummaries !== undefined ? { summaries: nextSummaries } : {}),
      ...(value.inbox.supervision
        ? {
          supervision: inboxRecords(
            previous.supervision,
            value.inbox.supervision,
          ),
        }
        : {}),
      ...(nextEntities !== undefined ? { entities: nextEntities } : {}),
    };
    setDiscoveryFailure(next, next.discoveryFailure);
    current.inbox = serializableInbox(next);
    directoryIndex = undefined;
    const equal = equalRecordContent(previous, current.inbox);
    if (equal) current.inbox = previous;
    const nextTaskScope = resolveInboxBaselineTaskScope({
      taskDirectory: value.taskDirectory,
      epoch: value.epoch,
      currentEpoch: currentEpoch?.() ?? 0,
      currentScope: currentScope?.(),
    });
    if (value.taskDirectory === null) {
      taskScope = undefined;
      resolveTasks();
    } else if (typeof value.taskDirectory === "string") {
      if (nextTaskScope !== undefined) {
        const scopeLeaf = nextDirIndex.resolve(value.taskDirectory);
        const active = currentScope?.();
        const effectiveScope = active !== undefined &&
            nextDirIndex.resolve(active) === scopeLeaf
          ? active
          : nextTaskScope;
        taskScope = effectiveScope;
        const scopedTasks = current.inbox.tasks.filter((task) =>
          nextDirIndex.resolve(task.directory) === scopeLeaf ||
          incomingTasks.has(task.id)
        );
        answerTasks(effectiveScope, scopedTasks);
        recordScopeOpened(effectiveScope);
      } else {
        resolveTasks();
      }
    } else if (nextTaskScope !== undefined) {
      taskScope = nextTaskScope;
      answerTasks(nextTaskScope, current.inbox.tasks);
      recordScopeOpened(nextTaskScope);
    } else {
      if (value.epoch !== undefined && value.epoch >= (currentEpoch?.() ?? 0)) {
        taskScope = undefined;
      }
      resolveTasks();
    }
    current.ready = true;
    projectsConfirmed = true;
    const overlayChanged = recomputeOverlay();
    if (
      ready && equal && scope === taskScope && !entityStates.isStale &&
      !overlayChanged.length
    ) return;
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
          observedSummary && generation === observedSummary.generation &&
          summaryRevision >= observedSummary.revision
        ) {
          observedSummary = undefined;
        }
        if (
          observed && generation === observed.generation &&
          revision >= observed.revision
        ) {
          observed = undefined;
        }
        if (!observed && !observedSummary) return;
        // An asynchronous baseline cannot cover a later observed patch or summary
        // gap. Reacquire instead of retaining an unbounded replay log or dropping
        // a mark, while preserving fresher already-applied summaries.
        const decision = evaluateInboxBaseline({
          currentGeneration: generation === value.generation
            ? generation
            : undefined,
          currentRevision: revision,
          currentSummaryRevision: summaryRevision,
          incomingGeneration: value.generation,
          incomingRevision: value.revision,
          incomingSummaryRevision: value.summaryRevision,
          observed,
          observedSummary,
        });
        if (!decision.accept) continue;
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
        if (op.task.closed) {
          const map = retainedOpenedMarks.get(
            resolveDirectory(op.task.directory),
          );
          if (map) {
            for (const id of op.task.sessions) map.delete(id);
            if (op.task.reopenSession) map.delete(op.task.reopenSession);
          }
        }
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
  const paintTask = (task: TaskRecord): boolean => {
    const scope = currentScope?.() ?? taskScope;
    if (
      !current.inbox.tasks.some(({ id }) => id === task.id) && (
        !scope ||
        resolveDirectory(task.directory) !== resolveDirectory(scope)
      )
    ) return false;
    // Task answers may borrow the previous array, so don't mutate that identity.
    const saved = current.inbox.tasks;
    const before = saved.find((item) => item.id === task.id);
    if (equalRecordContent(before, task)) return true;
    current.inbox.tasks = [...saved];
    apply(current.inbox, { op: "task.upsert", task });
    return true;
  };
  const applyEntities = (
    frame: Extract<ServerFrame, { t: "inbox.entities" }>,
  ): void => {
    if (
      (generation ?? entityGeneration ?? frame.generation) !== frame.generation
    ) return;
    if (
      !acceptEntityStreamRevision(
        Math.max(entityStreamRevision, entityBaselineRevision),
        frame.entityRevision,
      )
    ) return;
    entityGeneration = frame.generation;
    entityStreamRevision = frame.entityRevision;
    let selectionUpdated = false;
    let previousSelectedID: string | undefined;
    if (
      frame.selection &&
      acceptsSelectionEpoch(
        frame.selection.epoch,
        currentViewEpoch?.(),
        selectionEpoch,
      )
    ) {
      previousSelectedID = activeSelection?.sessionID;
      selectionManaged = true;
      selectionEpoch = frame.selection.epoch;
      activeSelection = frame.selection.sessionID === null ? undefined : {
        sessionID: frame.selection.sessionID,
        ...(frame.selection.composerLink !== undefined
          ? { composerLink: frame.selection.composerLink }
          : {}),
        ...(frame.selection.taskKey !== undefined
          ? { taskKey: frame.selection.taskKey }
          : {}),
      };
      selectionUpdated = true;
    }
    const serverChanged = new Set<string>();
    if (frame.baseline) {
      const incoming = frame.entities ?? {};
      for (const key of Object.keys(current.inbox.entities ?? {})) {
        if ((entityKeyRevisions.get(key) ?? -1) > frame.entityRevision) {
          continue;
        }
        if (!(key in incoming)) {
          if (paintEntity(key, null)) serverChanged.add(key);
        }
      }
      for (const [key, value] of Object.entries(incoming)) {
        if ((entityKeyRevisions.get(key) ?? -1) > frame.entityRevision) {
          continue;
        }
        if (
          paintEntity(
            key,
            applySelectionToEntity(value, activeSelection, selectionManaged),
          )
        ) {
          serverChanged.add(key);
        }
      }
      entityBaselineRevision = Math.max(
        entityBaselineRevision,
        frame.entityRevision,
      );
      for (const [key, rev] of entityKeyRevisions) {
        if (rev <= entityBaselineRevision) entityKeyRevisions.delete(key);
      }
    } else {
      for (const [key, value] of Object.entries(frame.entities ?? {})) {
        const floor = Math.max(
          entityBaselineRevision,
          entityKeyRevisions.get(key) ?? -1,
        );
        if (
          !acceptEntityKeyRevision({
            floor,
            incoming: frame.entityRevision,
            mode: "stream",
          })
        ) continue;
        entityKeyRevisions.set(key, frame.entityRevision);
        if (
          paintEntity(
            key,
            applySelectionToEntity(value, activeSelection, selectionManaged),
          )
        ) {
          serverChanged.add(key);
        }
      }
      for (const key of frame.remove ?? []) {
        const floor = Math.max(
          entityBaselineRevision,
          entityKeyRevisions.get(key) ?? -1,
        );
        if (
          !acceptEntityKeyRevision({
            floor,
            incoming: frame.entityRevision,
            mode: "stream",
          })
        ) continue;
        entityKeyRevisions.set(key, frame.entityRevision);
        if (paintEntity(key, null)) serverChanged.add(key);
      }
    }
    if (selectionUpdated) {
      if (
        previousSelectedID && previousSelectedID !== activeSelection?.sessionID
      ) {
        const prevKey = entityKey("session", previousSelectedID);
        const existing = current.inbox.entities?.[prevKey];
        if (
          existing &&
          paintEntity(
            prevKey,
            applySelectionToEntity(existing, activeSelection, selectionManaged),
          )
        ) {
          serverChanged.add(prevKey);
        }
      }
      if (activeSelection) {
        const nextKey = entityKey("session", activeSelection.sessionID);
        const existing = current.inbox.entities?.[nextKey];
        if (
          existing &&
          paintEntity(
            nextKey,
            applySelectionToEntity(existing, activeSelection, selectionManaged),
          )
        ) {
          serverChanged.add(nextKey);
        }
      }
    }
    const overlayChanged = recomputeOverlay();
    const observedKeys = mergeObservedEntityKeys(
      frame.baseline ? "all" : [...serverChanged],
      overlayChanged,
    );
    if (serverChanged.size > 0 || overlayChanged.length > 0) {
      advance();
      entityStates.observe(observedKeys, frame.live ? "live" : "historical");
      publish({
        baseline: false,
        entities: [...serverChanged],
        ...(!frame.live ? { admitted: true } : {}),
        projects: [],
        sessions: [],
        tasks: false,
        discovery: false,
      });
    } else if (entityStates.isStale) {
      publish({
        baseline: false,
        entities: [],
        ...(!frame.live ? { admitted: true } : {}),
        projects: [],
        sessions: [],
        tasks: false,
        discovery: false,
      });
    }
  };
  return {
    taskProjection(facts) {
      if (facts.generation !== generation) return false;
      let changed = false;
      const serverEntities: string[] = [];
      for (const { key, value } of facts.entities) {
        const floor = Math.max(
          entityBaselineRevision,
          entityKeyRevisions.get(key) ?? -1,
        );
        if (
          !acceptEntityKeyRevision({
            floor,
            incoming: facts.entityRevision,
            mode: "receipt",
          })
        ) continue;
        entityKeyRevisions.set(key, facts.entityRevision);
        const nextValue = value
          ? applySelectionToEntity(value, activeSelection, selectionManaged)
          : null;
        if (paintEntity(key, nextValue)) serverEntities.push(key);
      }
      const paintedLeaves = new Set<string>();
      for (const task of facts.tasks) {
        if (
          !acceptTaskEvidence(task.id, facts.revision, {
            generation: facts.generation,
          })
        ) continue;
        if (!paintTask(task)) continue;
        taskReceipts.set(task.id, { revision: facts.revision, task });
        paintedLeaves.add(resolveDirectory(task.directory));
        changed = true;
      }
      if (changed || serverEntities.length) {
        for (const leaf of paintedLeaves) {
          if (liveProjectTasks.has(leaf)) {
            const liveScope = taskScope !== undefined &&
                resolveDirectory(taskScope) === leaf
              ? taskScope
              : leaf;
            answerTasks(liveScope);
          } else if (projectTasks.has(leaf)) {
            setCanonicalTaskAnswer(
              retainedTaskAnswers,
              leaf,
              current.inbox.tasks.filter((task) =>
                resolveDirectory(task.directory) === leaf
              ),
              resolveDirectory,
            );
            resolveTasks();
          }
        }
        const overlayChanged = recomputeOverlay();
        const observedKeys = mergeObservedEntityKeys(
          serverEntities,
          overlayChanged,
        );
        advance();
        if (observedKeys.length) {
          entityStates.observe(observedKeys, "historical");
        }
        publish({
          baseline: false,
          projects: [],
          sessions: [],
          tasks: changed,
          ...(serverEntities.length ? { entities: serverEntities } : {}),
          discovery: false,
        });
      }
      return true;
    },
    projectTasks(directory) {
      void clock.state.revision;
      return projectTasks.get(directory);
    },
    allTasks() {
      void clock.state.revision;
      return currentAllTasks();
    },
    tasksRevalidating(directory) {
      void clock.state.revision;
      return projectTasks.has(directory) && !liveProjectTasks.has(directory);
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
        ...(cached.tasks
          ? {
            tasks: reconcileKeyed(
              current.inbox.tasks,
              [...cached.tasks],
              (task) => task.id,
            ),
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
          setCanonicalTaskAnswer(
            retainedTaskAnswers,
            leaf,
            list.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
            (dir) => index.resolve(dir),
          );
        }
      }
      resolveTasks();
      const overlayChanged = recomputeOverlay();
      advance();
      if (overlayChanged.length) {
        entityStates.observe(overlayChanged, "historical");
      }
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
      const resolve = (dir: string) => index.resolve(dir);
      const byLeaf = new Map<string, TaskRecord[]>();
      const affected = new Set<string>();
      let openedChanged = false;
      for (const entry of entries) {
        const leaf = resolve(entry.directory);
        if (!projectTasks.has(leaf)) {
          const sorted = [...entry.tasks].sort((a, b) =>
            a.order - b.order || a.id.localeCompare(b.id)
          );
          byLeaf.set(leaf, sorted);
          affected.add(leaf);
        }
        if (
          entry.openedSessions &&
          canMergeProjectOpenedMarks({
            hasLiveTasks: liveProjectTasks.has(leaf),
            hasLiveOpened: liveOpenedScopes.has(leaf),
            source: "cached",
          })
        ) {
          const nextMarks = openedMarkMap(entry.openedSessions);
          const previousMarks = retainedOpenedMarks.get(leaf);
          const sameMarks = previousMarks &&
            previousMarks.size === nextMarks.size &&
            [...nextMarks].every(([id, mark]) =>
              previousMarks.has(id) &&
              previousMarks.get(id)?.openedAt === mark.openedAt
            );
          if (!sameMarks) {
            retainedOpenedMarks.set(leaf, nextMarks);
            openedChanged = true;
            affected.add(leaf);
          }
        }
      }
      if (!byLeaf.size && !openedChanged) return;
      if (byLeaf.size) {
        const kept = current.inbox.tasks.filter((existing) =>
          !byLeaf.has(resolve(existing.directory))
        );
        const next = [...kept, ...[...byLeaf.values()].flat()].sort((a, b) =>
          a.order - b.order || a.id.localeCompare(b.id)
        );
        const reconciled = reconcileKeyed(
          current.inbox.tasks,
          next,
          (task) => task.id,
        );
        current.inbox = serializableInbox({
          ...current.inbox,
          tasks: reconciled,
        });
        for (const [leaf, sorted] of byLeaf) {
          setCanonicalTaskAnswer(retainedTaskAnswers, leaf, sorted, resolve);
        }
        resolveTasks();
      }
      const overlayChanged = recomputeOverlay();
      advance();
      if (overlayChanged.length) {
        entityStates.observe(overlayChanged, "historical");
      }
      publish({
        baseline: false,
        projects: [...affected],
        sessions: [],
        tasks: byLeaf.size > 0,
        discovery: false,
      });
    },
    seedProjectTasks(directory, tasks) {
      this.seedProjects!([{ directory, tasks }]);
    },
    clearSeed() {
      if (current.ready || generation !== undefined) return;
      projectsConfirmed = false;
      retainedTaskAnswers.clear();
      retainedOpenedMarks.clear();
      liveOpenedScopes.clear();
      taskAnswers.clear();
      taskScope = undefined;
      projectTasks.clear();
      liveProjectTasks.clear();
      directoryIndex = undefined;
      current.inbox = serializableInbox({
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
      });
      const overlayChanged = recomputeOverlay();
      advance();
      if (overlayChanged.length) {
        entityStates.observe(overlayChanged, "historical");
      }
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
      const next: TaskRecord[] = [];
      for (const existing of current.inbox.tasks) {
        const sameProject = index.resolve(existing.directory) === leaf;
        if (!sameProject) {
          next.push(existing);
          continue;
        }
        const replacement = incoming.get(existing.id);
        const fenced = taskEvidence.has(existing.id);
        if (fenced) {
          next.push(existing);
          incoming.delete(existing.id);
        } else if (replacement) {
          next.push(replacement);
          incoming.delete(existing.id);
        }
      }
      for (const task of incoming.values()) {
        if (!taskEvidence.has(task.id)) next.push(task);
      }
      next.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
      const reconciled = reconcileKeyed(
        current.inbox.tasks,
        next,
        (task) => task.id,
      );
      const leafTasks = reconciled.filter((task) =>
        index.resolve(task.directory) === leaf
      );
      const hadMatchingAnswer = liveProjectTasks.has(leaf) ||
        (projectTasks.has(leaf) &&
          equalRecordContent(projectTasks.get(leaf), leafTasks));
      const unchanged = equalRecordContent(current.inbox.tasks, reconciled);
      if (unchanged && hadMatchingAnswer) return;
      if (!unchanged) {
        current.inbox = serializableInbox({
          ...current.inbox,
          tasks: reconciled,
        });
      }
      if (!liveProjectTasks.has(leaf)) {
        setCanonicalTaskAnswer(
          retainedTaskAnswers,
          leaf,
          leafTasks,
          (dir) => index.resolve(dir),
        );
      }
      resolveTasks();
      const overlayChanged = recomputeOverlay();
      advance();
      if (overlayChanged.length) {
        entityStates.observe(overlayChanged, "historical");
      }
      publish({
        baseline: false,
        projects: [directory],
        sessions: [],
        tasks: true,
        discovery: false,
      });
    },
    hasLiveTaskScope(directory) {
      void clock.state.revision;
      const leaf = resolveDirectory(directory);
      return current.ready && !!taskScope &&
        resolveDirectory(taskScope) === leaf && liveProjectTasks.has(leaf);
    },
    mergeProjectOpenedMarks(directory, opened, options) {
      const leaf = resolveDirectory(directory);
      const source = options?.source ?? "live";
      if (
        !canMergeProjectOpenedMarks({
          hasLiveTasks: liveProjectTasks.has(leaf),
          hasLiveOpened: liveOpenedScopes.has(leaf),
          source,
        })
      ) return;
      if (source === "live") liveOpenedScopes.add(leaf);
      const next = openedMarkMap(opened);
      const previous = retainedOpenedMarks.get(leaf);
      if (
        previous && previous.size === next.size &&
        [...next].every(([id, mark]) =>
          previous.has(id) && previous.get(id)?.openedAt === mark.openedAt
        )
      ) return;
      retainedOpenedMarks.set(leaf, next);
      advance();
    },
    invalidateProjectTasks,
    stop() {
      alive = false;
      projectsConfirmed = false;
      liveOpenedScopes.clear();
      listeners.clear();
      epoch++;
      recoveryController?.abort();
      recoveryController = undefined;
      recovering = undefined;
      entityStates.stop();
    },
    get projectsConfirmed() {
      void clock.state.revision;
      return projectsConfirmed;
    },
    admitProject(project: ProjectRecord) {
      if (!alive) return;
      const wasConfirmed = projectsConfirmed;
      projectsConfirmed = true;
      const changed = apply(current.inbox, { op: "project.upsert", project });
      if (!changed && wasConfirmed) return;
      advance();
      publish({
        baseline: false,
        projects: [project.directory],
        sessions: [],
        tasks: false,
        discovery: false,
        projectAdmitted: true,
      });
    },
    state,
    entities: entityStates,
    openedMarks,
    setOpened(sessionID, opened, title, task) {
      const intent = rpc.intent?.();
      const params = { sessionID, opened, ...(opened && task && { task }) };
      if (!intent) return rpc.call("sessions.opened", params);
      const existing = choices.get(sessionID) ?? [];
      const choice: Choice = {
        intent,
        opened,
        order: ++openOrder,
        epoch,
        base: openedEntity(sessionID),
        ...(!opened && {
          afterOpen: existing.filter((choice) =>
            choice.opened && choice.epoch === epoch
          ),
        }),
      };
      const saved = openQueue.then(async () => {
        try {
          const result = await rpc.call("sessions.opened", params, {
            intent,
            facts: {
              actionLabel: opened ? "Opening session" : "Closing session",
              target: { sessionID, ...(title ? { label: title } : {}) },
            },
          });
          // A stale positive intent has no publication to wait for. Recovered
          // receipts take the same path as live results.
          if (opened && result === false) settle(sessionID, intent, false);
          else {
            choice.saved = true;
            if (!opened) {
              for (const map of retainedOpenedMarks.values()) {
                map.delete(sessionID);
              }
            }
          }
          advance();
          return result;
        } catch (error) {
          if (settle(sessionID, intent, false)) advance();
          throw error;
        }
      });
      openQueue = saved.then(() => {}, () => {});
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
        resetEntityFence();
        summaryRevision = 0;
        settlementGeneration = undefined;
        settlementRevision = 0;
        recovering = undefined;
        observed = undefined;
        observedSummary = undefined;
      } else if (frame.t === "inbox.entities") {
        applyEntities(frame);
      } else if (frame.t === "inbox.snapshot") {
        baseline(frame);
        if (
          observed && observed.generation === generation &&
          revision >= observed.revision
        ) {
          observed = undefined;
        }
        if (
          observedSummary && observedSummary.generation === generation &&
          summaryRevision >= observedSummary.revision
        ) {
          observedSummary = undefined;
        }
        if (!observed && !observedSummary) recoveryController?.abort();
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
        if (
          observedSummary && observedSummary.generation === generation &&
          summaryRevision >= observedSummary.revision
        ) {
          observedSummary = undefined;
          if (!observed) recoveryController?.abort();
        }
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
        const overlayChanged = recomputeOverlay();
        clock.update((draft) => {
          draft.revision++;
        });
        if (overlayChanged.length) {
          entityStates.observe(overlayChanged, "historical");
        }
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
        for (const op of frame.ops) {
          if (op.op === "task.upsert" || op.op === "task.remove") {
            const id = op.op === "task.upsert" ? op.task.id : op.id;
            if (
              !acceptTaskEvidence(id, frame.taskRevision ?? -1, {
                generation: frame.generation,
                cut: frame.revision,
              })
            ) continue;
          }
          if (apply(current.inbox, op)) content.push(op);
        }
        if (!content.length) return;
        if (
          canRecordOpenedInScope(
            taskScope,
            currentScope?.(),
            resolveDirectory,
          ) &&
          content.some((op) =>
            op.op === "task.upsert" || op.op === "task.remove"
          )
        ) {
          answerTasks(taskScope!);
        }
        const overlayChanged = recomputeOverlay();
        advance();
        const projects = new Set<string>(),
          sessions = new Set<string>();
        let tasks = false, discovery = false;
        for (const op of content) {
          switch (op.op) {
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
        if (overlayChanged.length) {
          entityStates.observe(overlayChanged, "historical");
        }
        publish({
          baseline: false,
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
    async openSession(
      sessionID: string,
      directory: string,
      terminal =
        current.inbox.entities?.[entityKey("session", sessionID)]?.terminal ??
          0,
    ): Promise<void> {
      const value = entityStates.get(entityKey("session", sessionID));
      const runID = value?.terminal === terminal ? value.runID : undefined;
      try {
        await rpc.call("projects.visit", { directory });
      } catch (error) {
        reportDiagnostic(report, error);
      }
      await rpc.call("sessions.seen", {
        sessionID,
        terminal,
        ...(runID ? { runID } : {}),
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
    acknowledgeIfUnseen(sessionID: string, options?: RequestOptions) {
      const target = unseenSessionFinish(entityStates, sessionID);
      if (!target) return Promise.resolve(undefined);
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
