// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AcknowledgeScope,
  type AddedProject,
  type AttentionEntry,
  effectiveProjectInactive,
  entityHasActiveLamp,
  entityKey,
  entityRequiresVisibility,
  entityRetainsTranscript,
  entityRetainsVisibility,
  type EntityState,
  errorMessage,
  type HarnessState,
  type InboxBaseline,
  type InboxSnapshot,
  inboxSnapshotRecord,
  type IndexEntry,
  type IndexMetadata,
  isCancellation,
  type OpenedEcho,
  type ProjectMove,
  type ProjectRecord,
  type ProjectStatus,
  type ServerFrame,
  type SessionStructure,
  taskEntityID,
  type TaskOpenWitness,
  type TaskRecord,
  type ViewLease,
} from "@otk/protocol";
import {
  applyStartupChunks,
  HarnessError,
  type ProjectEvidence,
  runServingTurn,
  type SessionIdentity,
} from "@otk/harness";
import type {
  Checkouts,
  Finishes,
  PermissionStore,
  PersistedDeliveryReceipt,
  ProgramStore,
  Projects,
  ProjectStatusStore,
  ProjectTemplates,
  Seen,
  StoreWrite,
  Tasks,
} from "@otk/store";
import { ProjectOrderStore, StorageFailure, storageProblem } from "@otk/store";
import type { IndexStore } from "../index/store.ts";
import { ProjectSummaries } from "../index/project-summaries.ts";
import {
  provenDeliveryReceipt,
  SessionSupervision,
  staleRetainedFinish,
} from "../index/supervision.ts";
import { EntityStates } from "../index/entity-states.ts";
import { parseStoredProjectStates } from "../index/project-state-since.ts";
import {
  type IdentityChange,
  ProjectIdentity,
  seedPreparationBudgetMs,
} from "../index/project-identity.ts";
import {
  ProjectEvidenceReconciler,
  type ProjectEvidenceState,
  type ReadProjectEvidence,
} from "../index/project-evidence.ts";
import { ProjectOrder } from "./project-order.ts";
import { ProjectPrograms } from "./programs.ts";
import { ExecutionFailure } from "../requests/failures.ts";
import type { ProgramContainerRuntime } from "./program-container-runtime.ts";
import type { FrameSource } from "../ws/connections.ts";
import {
  isMissingSessionError,
  optionalSessionDirectory,
  type RpcContext,
  type RpcRegistry,
} from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import {
  ensureProjectDirectory,
  pathTemplate,
  projectDirectoryParam,
  projectPath,
  resolveProjectDirectoryFromTemplates,
  scanProjects,
  validateProjectName,
} from "./project-scan.ts";
import {
  localExecution,
  localResultExecution,
  localWrite,
  metadataReceipt,
  preparedLocalExecution,
  readExecution,
} from "../requests/policies.ts";
import {
  acknowledgeReceipt,
  openedReceipt,
  projectReceipt,
  projectSessionReceipt,
  seenReceipt,
  templatesReceipt,
  visitReceipt,
} from "./inbox-receipts.ts";
import { receiptTarget } from "./placed-target.ts";
import { openInboxView, selectedSessionEntity } from "./inbox-view.ts";
import { type InboxMaps, InboxPublisher } from "./inbox-publication.ts";
import {
  prepareTaskHierarchy,
  projectTaskDestination,
  registerInboxTasks,
} from "./inbox-tasks.ts";
import { taskCreate } from "./task-create.ts";
import { createdReceipt, requireSessionSource } from "./session-receipts.ts";
import type { ContentSession } from "@otk/protocol";
import { SigningFeature } from "./signing.ts";

export interface SessionEntityRemoval {
  id: string;
  /** Native tombstone/removal, never cache eviction or owner transfer. */
  permanent: boolean;
}
export type SessionEntityListener = (
  upserts: readonly EntityState[],
  removals: readonly SessionEntityRemoval[],
) => void;

const orderMoveReceipt = metadataReceipt(
  "project-order-move",
  function parseOrderMove(value) {
    if (value !== true) throw new TypeError("Invalid project move receipt");
    return true;
  },
);

/** Whether a task entity carries active attention or dependencies and should
 * publish connection-wide (matching project:*), excluding closed tasks. */
export function taskEntityPublishesGlobally(
  value: EntityState | undefined,
  taskClosed: (taskID: string) => boolean,
): boolean {
  if (!value || value.kind !== "task") return false;
  if (
    value.id.startsWith("task/") &&
    taskClosed(value.id.slice("task/".length))
  ) {
    return false;
  }
  return value.state !== "none" || !!value.dependencies;
}

/** Whether a state belongs in the connection-wide part of a leased baseline. */
export function entityPublishesInSnapshot(
  value: EntityState,
  taskClosed: (taskID: string) => boolean,
): boolean {
  if (value.kind === "session") return entityRetainsTranscript(value);
  if (value.kind === "task") {
    return taskEntityPublishesGlobally(value, taskClosed);
  }
  if (value.kind === "global") return true;
  if (value.kind === "project" && value.stateSince !== undefined) return true;
  return entityHasActiveLamp(value);
}

/** Build pre-hydration supervision metadata from a joined SessionIdentity. */
export function identityMetadataStub(
  identity: SessionIdentity,
  finishTime: number,
): IndexMetadata {
  const delivered = identity.delivered &&
      identity.parentID !== undefined &&
      identity.delivered.parentID === identity.parentID &&
      identity.delivered.receipt.length > 0 &&
      Number.isSafeInteger(identity.delivered.terminal) &&
      identity.delivered.terminal > 0 &&
      identity.delivered.terminal >= finishTime
    ? identity.delivered
    : undefined;
  const terminal = delivered ? delivered.terminal : finishTime;
  return {
    id: identity.id,
    directory: identity.directory,
    projectID: identity.projectID ?? "",
    ...(identity.parentID ? { parentID: identity.parentID } : {}),
    title: "",
    archived: !!identity.archived,
    timeCreated: 0,
    timeUpdated: 0,
    status: "idle",
    ...(terminal > 0 || delivered
      ? {
        activity: {
          ...(terminal > 0 ? { terminal } : {}),
          ...(delivered
            ? {
              delivered,
              ...(delivered.runID ? { runID: delivered.runID } : {}),
            }
            : {}),
        },
      }
      : {}),
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

/** An old unseen finish from before a project was marked inactive never
 * reactivates it on later hydration or restart; only newer finishes do. */
export function finishReactivatesInactiveProject(
  terminal: number,
  inactiveAt: number | undefined,
): boolean {
  return inactiveAt === undefined || terminal > inactiveAt;
}

/** Archived or deleted sessions are never projected as open in a task strip. */
export function visibleOpenedAt(
  entry: Pick<IndexMetadata, "archived" | "deleted"> | undefined,
  openedAt: number | null | undefined,
): number | null | undefined {
  return entry?.archived || entry?.deleted ? undefined : openedAt;
}

/** Current non-active unseen finishes in a project are acknowledged when the
 * user marks that project inactive, so only live work or a newer finish can
 * bring it back to Active. */
export function projectDeactivationAcknowledgements(
  entries: readonly {
    session: string;
    active: boolean;
    unseen: boolean;
    terminal: number;
    runID?: string;
  }[],
): { session: string; terminal: number; runID?: string }[] {
  return entries.flatMap(({ session, active, unseen, terminal, runID }) =>
    !active && unseen && Number.isSafeInteger(terminal) && terminal > 0
      ? [{ session, terminal, ...(runID ? { runID } : {}) }]
      : []
  );
}

/** Only active, unarchived, non-closed-task, undelivered root sessions may
 * restore a yellow project finish before their full metadata is hydrated. */
export function restorableUnseenIdentity(
  supervision: SessionSupervision,
  identity: SessionIdentity,
  seenTime: number,
  finishTime: number,
  closedTask: boolean,
): boolean {
  if (identity.archived || closedTask || identity.parentID !== undefined) {
    return false;
  }
  const verdict = supervision.session(
    identityMetadataStub(identity, finishTime),
    seenTime,
    finishTime,
  );
  return verdict.status === "finished" && verdict.unseen === true;
}

type SeenEntry = { sessionID: string; terminal: number; runID?: string };
type OpenedWrite = {
  sessionID: string;
  opened: boolean;
  proof?: { root: string; task?: TaskOpenWitness };
};

function writeSessionOpened(
  tasks: Tasks,
  seen: Seen,
  tx: StoreWrite,
  { sessionID, opened, proof }: OpenedWrite,
  user: string,
): boolean {
  if (opened) {
    if (!proof || tasks.owner(proof.root) !== proof.task?.id) return false;
    if (proof.task) {
      const [task] = tasks.getMany([proof.task.id]);
      if (!task || (task.closeRevision ?? 0) !== proof.task.closeRevision) {
        return false;
      }
    }
  }
  seen.setOpened(user, sessionID, opened, tx);
  return opened;
}

/** Only legacy/unindexed identities need native validation for local Seen writes. */
export function acknowledgementValidationIDs(
  entries: readonly { sessionID: string }[],
  metadataOf: (
    sessionID: string,
  ) => Pick<IndexMetadata, "deleted" | "directory" | "owner"> | undefined,
): string[] {
  const needed: string[] = [];
  for (const { sessionID } of entries) {
    const meta = metadataOf(sessionID);
    if (meta?.deleted) continue;
    if (meta?.owner !== undefined && meta.directory) continue;
    needed.push(sessionID);
  }
  return needed;
}

function acknowledgeSessions(
  seen: Seen,
  user: string,
  entries: readonly SeenEntry[],
  tx: StoreWrite,
) {
  return seen.acknowledgeMany(
    user,
    entries.map(({ sessionID, terminal, runID }) => ({
      session: sessionID,
      terminal,
      runID,
    })),
    tx,
  );
}

function parseTaskOpenWitness(value: unknown): TaskOpenWitness | undefined {
  if (value === undefined) return;
  const task = object(value);
  if (
    !Number.isSafeInteger(task.closeRevision) || Number(task.closeRevision) < 0
  ) {
    throw new HarnessError("params", "Expected task close revision");
  }
  return { id: text(task, "id")!, closeRevision: Number(task.closeRevision) };
}
import type { SigningHolder } from "./signing-holder.ts";
import type { SigningPeers } from "../peers/pool.ts";
import { SigningPolicy } from "./signing-policy.ts";
import type {
  TerminalChange,
  TerminalTracking,
} from "../terminals/tracking.ts";
export interface InboxStores {
  projects: Projects;
  projectStatus?: ProjectStatusStore;
  order?: ProjectOrderStore;
  tasks: Tasks;
  seen: Seen;
  permissions?: PermissionStore;
  finishes: Finishes;
  templates: ProjectTemplates;
  checkouts?: Checkouts;
  programs?: ProgramStore;
  signing?: SigningHolder;
  signingPeers?: SigningPeers;
}
type RankFailure = { error: unknown };
type RankWaiter = (failure?: RankFailure) => void;

/** A received operation's target: its session, or its project directory. */
interface OperationTarget {
  kind: "session" | "directory";
  id: string;
}

/** Order a project view's session keys so the selected session's visible
 * descendants and the selected task's active sessions arrive first, ahead of
 * other open tasks and background project rows. */
export function prioritizeViewTaskKeys(input: {
  selectedDescendants?: Iterable<string>;
  selectedTaskID?: string;
  selectedTaskMembers?: Iterable<string>;
  tasks: readonly TaskRecord[];
  extras?: Iterable<string>;
}): string[] {
  const ids = new Set<string>();
  const addTask = (task: TaskRecord) => {
    if (task.closed) return;
    for (const id of task.sessions) ids.add(id);
    if (task.reopenSession) ids.add(task.reopenSession);
  };
  for (const id of input.selectedDescendants ?? []) ids.add(id);
  const selectedTask = input.selectedTaskID
    ? input.tasks.find((task) =>
      !task.closed && task.id === input.selectedTaskID
    )
    : undefined;
  if (selectedTask) {
    addTask(selectedTask);
    for (const id of input.selectedTaskMembers ?? []) ids.add(id);
  }
  const orderedTasks = [...input.tasks]
    .filter((task) => !task.closed && task.id !== selectedTask?.id)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  for (const task of orderedTasks) addTask(task);
  for (const id of input.extras ?? []) ids.add(id);
  return [...ids];
}

/** Application-owned metadata only; the index remains the sole session owner. */
export class InboxFeature implements FrameSource {
  readonly taskCreation: ReturnType<typeof taskCreate>;
  #taskScopes = new Map<string, () => ViewLease>();
  #taskProjects = new Map<string, readonly TaskRecord[]>();
  *#listedTasks(view: ViewLease): Iterable<string> {
    const directory = this.#directory(view);
    if (!directory) return;
    const scopes = new Set<string>([
      directory,
      ...(this.summaries.values.get(directory)?.scopes ?? []),
    ]);
    for (const leaf of this.summaries.leaves(directory)) {
      scopes.add(leaf);
      for (const scope of this.summaries.values.get(leaf)?.scopes ?? []) {
        scopes.add(scope);
      }
    }
    const visitedLeaves = new Set<string>();
    for (const scope of scopes) {
      const leaf = this.summaries.leaf(scope);
      if (!visitedLeaves.has(leaf)) {
        visitedLeaves.add(leaf);
        yield* this.states.listed(leaf);
      }
      yield taskEntityID("discovered", scope);
    }
  }
  #projectTasks(
    directory: string,
    admitted: Iterable<string> = [],
  ): readonly TaskRecord[] {
    const listed = new Set(
      this.#listedTasks({ directory, epoch: 0, crumbs: [], rows: [] }),
    );
    for (const id of admitted) {
      const task = this.index.hierarchy.node(id)?.taskID;
      if (task) listed.add(taskEntityID("task", task));
    }
    let value = this.#taskProjects.get(directory);
    if (!value) {
      value = [...this.#tasks.values()].filter((task) =>
        (this.summaries.values.get(directory)?.scopes ?? [directory]).includes(
          task.directory,
        )
      );
      this.#taskProjects.set(directory, value);
    }
    const local = new Set(value.map((task) => task.id));
    return [
      ...value,
      ...[...listed].flatMap((identity) => {
        if (!identity.startsWith("task/")) return [];
        const id = identity.slice("task/".length), task = this.#tasks.get(id);
        return task && !local.has(id) ? [task] : [];
      }),
    ];
  }
  #invalidateTasks(scope: string): void {
    for (const directory of this.#taskProjects.keys()) {
      if (
        (this.summaries.values.get(directory)?.scopes ?? [directory]).includes(
          scope,
        )
      ) this.#taskProjects.delete(directory);
    }
  }
  #views = new Map<string, () => InboxBaseline>();
  taskDestination(
    id: string,
  ): import("@otk/protocol").TaskDestination | null {
    return projectTaskDestination(this.index, this.#tasks, id);
  }
  /** Active (non-closed) tasks belonging to a project directory, ordered for immediate delivery. */
  activeProjectTasks(directory: string): TaskRecord[] {
    const resolved = this.summaries.leaf(directory);
    return this.#projectTasks(resolved)
      .filter((task) => !task.closed)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .map((task) => ({ ...task, sessions: [...task.sessions] }));
  }
  /** Opened session marks for a project's active tasks (and selected task) from in-memory state. */
  openedSessionsForProject(
    directory: string,
    taskID?: string,
  ): Record<string, number | null> {
    this.#identity();
    const opened = this.#opened.get(this.user);
    if (!opened?.size) return {};
    const resolved = this.summaries.leaf(directory);
    const scopes = new Set(
      this.summaries.values.get(resolved)?.scopes ?? [resolved],
    );
    const tasks = this.activeProjectTasks(resolved);
    const taskIDs = new Set(tasks.map((task) => task.id));
    if (taskID && !this.#tasks.get(taskID)?.closed) taskIDs.add(taskID);
    const taskRoots = new Set<string>();
    for (const task of tasks) {
      for (const id of task.sessions) taskRoots.add(id);
      if (task.reopenSession) taskRoots.add(task.reopenSession);
    }
    if (taskID) {
      const selected = this.#tasks.get(taskID);
      if (selected && !selected.closed) {
        for (const id of selected.sessions) taskRoots.add(id);
        if (selected.reopenSession) taskRoots.add(selected.reopenSession);
      }
    }
    const result: Record<string, number | null> = {};
    for (const [id, openedAt] of opened) {
      if (this.index.getMetadata(id)?.deleted) continue;
      const node = this.index.hierarchy.node(id);
      if (node?.taskID && this.#tasks.get(node.taskID)?.closed) continue;
      const inTask = taskRoots.has(id) ||
        (!!node?.taskID && taskIDs.has(node.taskID)) ||
        (!!node?.rootID && taskRoots.has(node.rootID));
      const inScope = scopes.has(
        this.index.getMetadata(id)?.directory ?? node?.projectDirectory ?? "",
      );
      if (inTask || inScope) result[id] = openedAt;
    }
    return result;
  }
  /** Lightweight metadata for a task's known sessions from in-memory index (no harness I/O). */
  taskSessionStructures(
    taskID: string,
    opened?: Readonly<Record<string, number | null>>,
  ): SessionStructure[] {
    const task = this.#tasks.get(taskID);
    if (!task || task.closed) return [];
    const ids = new Set<string>(task.sessions);
    if (task.reopenSession) ids.add(task.reopenSession);
    for (const id of this.index.hierarchy.members(taskID)) ids.add(id);
    for (const id of Object.keys(opened ?? {})) {
      const node = this.index.hierarchy.node(id);
      if (
        node?.taskID === taskID ||
        (node?.rootID && task.sessions.includes(node.rootID))
      ) ids.add(id);
    }
    const result: SessionStructure[] = [];
    for (const id of ids) {
      const indexed = this.index.getMetadata(id);
      if (!indexed || indexed.deleted) continue;
      result.push({
        id: indexed.id,
        directory: indexed.directory,
        ...(indexed.parentID ? { parentID: indexed.parentID } : {}),
        title: indexed.title,
        hierarchy: this.index.hierarchy.node(indexed.id),
        timeCreated: indexed.timeCreated,
      });
    }
    return result;
  }
  retained(): readonly string[] {
    const user = this.user;
    return [
      ...new Set([
        ...this.#opened.get(user)?.keys() ?? [],
        ...this.#terminalSource?.counts.sessions.keys() ?? [],
      ]),
    ];
  }
  retainedTerminals(
    candidates: readonly string[] = [...this.#finishes.keys()],
  ): readonly string[] {
    const user = this.user;
    return candidates.filter((id) =>
      (this.#finishes.get(id) ?? 0) > 0 && !this.#inClosedTask(id) &&
      this.#unseen(id, user)
    );
  }
  hasUnseenFinish(id: string): boolean {
    return !this.index.snapshotEntry(id)?.deleted &&
      this.#unseen(id, this.user);
  }
  async restoreUnseenProjects(
    instance: string,
    identities: readonly SessionIdentity[],
    current: () => boolean,
  ): Promise<void> {
    const user = this.user;
    this.#identity();
    await applyStartupChunks(
      identities,
      {
        maxRows: this.snapshotRows ?? 128,
        budgetMs: seedPreparationBudgetMs,
        cpu: 1,
      },
      this.#dependencyAbort.signal,
      (rows) => {
        if (!current() || this.user !== user) return;
        const placements: [string, string, number?][] = [];
        for (const identity of rows) {
          const { id, directory, projectID } = identity;
          if (
            this.#finishes.has(id) && !this.index.getMetadata(id) &&
            this.#canRestoreUnseen(identity, user)
          ) {
            placements.push([
              id,
              this.summaries.leaf(directory, projectID, instance),
              this.#finishes.get(id),
            ]);
          }
        }
        this.summaries.restoreFinishes(placements);
      },
    );
  }
  /** Retire pre-hydration restored finishes for sessions native proved absent. */
  retireAbsentRestoredFinishes(ids: readonly string[]): void {
    const absent = ids.filter((id) => !this.index.getMetadata(id));
    if (!absent.length) return;
    this.summaries.restoreFinishes(absent.map((id) => [id, undefined]));
  }
  #inClosedTask(id: string, parentID?: string): boolean {
    const owner = this.stores.tasks.owner(id) ??
      (parentID ? this.stores.tasks.owner(parentID) : undefined);
    return !!(owner && this.#tasks.get(owner)?.closed);
  }
  #hasOpenTasks(checkout: string): boolean {
    for (const task of this.#tasks.values()) {
      if (task.closed) continue;
      const leaf = this.summaries?.leaf(task.directory) ?? task.directory;
      if (leaf === checkout || task.directory === checkout) return true;
    }
    return false;
  }
  #canRestoreUnseen(identity: SessionIdentity, user: string): boolean {
    const published = user === this.user &&
      this.states.get(entityKey("session", identity.id));
    if (published) {
      return published.state === "finished" && published.counts.unseen > 0;
    }
    return restorableUnseenIdentity(
      this.supervision,
      identity,
      this.#seenTerminal(identity.id, user),
      this.#finishes.get(identity.id) ?? 0,
      this.#inClosedTask(identity.id, identity.parentID),
    );
  }
  #unseen(id: string, user: string, identity?: SessionIdentity): boolean {
    const entry = this.index.getMetadata(id);
    const published = user === this.user &&
      this.states.get(entityKey("session", id));
    if (published) return published.counts.unseen > 0;
    const finishTime = this.#finishes.get(id) ?? 0;
    // Before native hydration, retained history uses joined identity evidence
    // when available so delivered helpers and archived rows never appear unseen.
    const metadata = entry ??
      identityMetadataStub(
        identity ?? { id, directory: "", projectID: "" },
        finishTime,
      );
    if (metadata.archived) return false;
    return this.supervision.session(
      metadata,
      this.#seenTerminal(id, user),
      finishTime,
    ).unseen === true;
  }
  #seenTerminal(id: string, user: string): number {
    const entry = this.index.getMetadata(id);
    const runID = entry && this.supervision.terminalRun(entry);
    return this.#seenForRun(id, user, runID);
  }
  #seenForRun(id: string, user: string, runID?: string): number {
    return runID ? this.stores.seen.runTerminal(user, id, runID) : Math.max(
      this.#seen.get(user)?.get(id) ?? 0,
      this.#runSeen.get(user)?.get(id) ?? 0,
    );
  }
  #directory(view: ViewLease): string | undefined {
    return view.directory ??
      (view.selected
        ? this.index.getMetadata(view.selected)?.directory
        : undefined);
  }
  keys(view: ViewLease): string[] {
    const directory = this.#directory(view);
    if (!directory) return [];
    const selectedDescendants: string[] = [];
    // Mandatory family attention follows native ancestry across checkout scopes,
    // independently of checkout-local task membership. These are scalar leases.
    if (view.selected) {
      for (const id of this.index.descendants(view.selected)) {
        const entry = this.index.getMetadata(id);
        if (
          id !== view.selected && !entry?.deleted &&
          entityRetainsVisibility(this.states.get(entityKey("session", id)))
        ) selectedDescendants.push(id);
      }
    }
    const tasks = this.#projectTasks(
      directory,
      view.selected ? [view.selected] : [],
    );
    const selectedTaskID = view.selected
      ? (this.index.hierarchy.node(view.selected)?.taskID ??
        this.stores.tasks.owner(view.selected) ??
        tasks.find((task) =>
          !task.closed && (task.sessions.includes(view.selected!) ||
            task.reopenSession === view.selected)
        )?.id)
      : undefined;
    const selectedTaskMembers: string[] = [];
    if (selectedTaskID) {
      for (const id of this.index.hierarchy.members(selectedTaskID)) {
        const entry = this.index.getMetadata(id);
        if (
          !entry?.deleted &&
          entityRetainsVisibility(this.states.get(entityKey("session", id)))
        ) selectedTaskMembers.push(id);
      }
    }
    const scopes = new Set(
      this.summaries.values.get(directory)?.scopes ?? [directory],
    );
    const extras: string[] = [];
    for (const scope of scopes) {
      for (const id of this.#terminalSource?.owners(scope) ?? []) {
        if (!this.index.getMetadata(id)?.deleted) extras.push(id);
      }
    }
    for (const id of this.#visibleSessions) {
      const entry = this.index.getMetadata(id);
      if (entry && !entry.deleted && scopes.has(entry.directory)) {
        extras.push(id);
      }
    }
    return prioritizeViewTaskKeys({
      selectedDescendants,
      selectedTaskID,
      selectedTaskMembers,
      tasks,
      extras,
    });
  }
  project(entry: IndexEntry, _view: ViewLease): IndexEntry {
    return {
      ...entry,
      hierarchy: this.index.hierarchy.node(entry.id),
      hierarchyRevision: this.index.hierarchy.revision,
    };
  }
  open(
    view: () => ViewLease,
    id: string,
    entries: () => ReadonlySet<string>,
  ): FrameSource {
    return openInboxView(view, id, entries, {
      index: this.index,
      states: this.states,
      summaries: this.summaries,
      tasks: this.stores.tasks,
      taskScopes: this.#taskScopes,
      views: this.#views,
      publications: this.#publication.publications,
      generation: () => this.#publication.generation,
      taskRevision: () => this.#publication.taskRevision,
      entityRevision: () => this.#publication.entityRevision,
      summaryRevision: () => this.#publication.summaryRevision,
      listedTasks: (view) => this.#listedTasks(view),
      publishedTaskKeys: () =>
        [...this.#entityPublication].filter((key) =>
          key.startsWith(entityKey("task", ""))
        ),
      isPublishedTask: (key) => this.#entityPublication.has(key),
      directory: (view) => this.#directory(view),
      projectTasks: (directory, entries) =>
        this.#projectTasks(directory, entries),
      seen: (id) => this.#seen.get(this.user)?.get(id),
      finish: (id) => this.#finishes.get(id),
      flush: () => this.#publication.flush(),
      get: (view, leased) => this.get(view, leased),
      socketSnapshot: (value) => this.#publication.socketSnapshot(value),
      listen: (listener) => this.listen(listener),
      keys: (view) => this.keys(view),
      hydrate: this.hydrate &&
        ((ids, signal, selected) =>
          this.hydrate!(ids, signal, { mode: "view", selected })),
    });
  }
  #publication = new InboxPublisher({
    closed: () => this.#closed,
    identity: () => this.#identity(),
    maps: () => this.#maps(),
    templates: () => this.#templates,
    discovered: () => this.#discovered,
    discoveryError: () => this.#discoveryError,
    snapshotRows: () => this.snapshotRows,
    snapshotPending: () => this.snapshotPending,
  });
  #stops: (() => void)[] = [];
  #projects = new Map<string, ProjectRecord>();
  #stagedProjects = new Map<string, ProjectRecord>();
  #projectRanks = new Map<string, Set<string>>();
  #projectRankWaiters = new Map<string, Set<RankWaiter>>();
  #rankRetry: ReturnType<typeof setTimeout> | undefined;
  #rankRetryQueued = false;
  #tasks = new Map<string, TaskRecord>();
  #taskProjection(
    ids: readonly string[],
    roots: readonly string[],
  ): import("@otk/protocol").TaskProjectionReceipt {
    const index = this.index.taskFamilies(roots);
    const keys = new Set(ids.map((id) => entityKey("task", id)));
    for (const id of roots) {
      const directory = this.index.hierarchy.directory(id);
      if (directory) {
        keys.add(entityKey("task", taskEntityID("discovered", directory)));
      }
      const sessionKey = entityKey("session", id);
      if (this.states.get(sessionKey)) keys.add(sessionKey);
    }
    return {
      inbox: {
        generation: this.#publication.generation,
        revision: this.#publication.taskRevision,
        tasks: ids.flatMap((id) => this.#tasks.get(id) ?? []),
        entityRevision: this.#publication.entityRevision,
        entities: [...keys].map((key) => ({
          key,
          value: this.states.get(key) ?? null,
        })),
      },
      index,
    };
  }
  #acknowledgementProjection(
    sessionIDs: readonly string[],
    taskID?: string,
  ): import("@otk/protocol").TaskProjectionReceipt | undefined {
    if (!sessionIDs.length) return undefined;
    return {
      inbox: {
        generation: this.#publication.generation,
        revision: this.#publication.taskRevision,
        tasks: [],
        entityRevision: this.#publication.entityRevision,
        entities: this.states.affectedKeys(sessionIDs, taskID).map((key) => ({
          key,
          value: this.states.get(key) ?? null,
        })),
      },
      index: this.index.taskFamilies([]),
    };
  }
  #templates: string[] = [];
  #closed = false;
  #discovered: string[] = [];
  #discoveryError = "";
  #scanVersion = 0;
  #policies: ReturnType<Projects["policies"]> = [];
  #seen = new Map<string, Map<string, number>>();
  #runSeen = new Map<string, Map<string, number>>();
  #opened = new Map<string, Map<string, number | null>>();
  #finishes = new Map<string, number>();
  #deliveries: Map<string, PersistedDeliveryReceipt>;
  /** Disproved receipts whose stored row still has to be deleted. */
  #withdrawnDeliveries = new Set<string>();
  #transcriptMarkListeners = new Set<() => void>();
  #recordFinish(id: string, time: number, reconciled = false): void {
    const previous = this.#finishes.get(id);
    if (!reconciled && previous !== undefined && previous >= time) return;
    this.#finishes.set(id, time);
  }
  readonly supervision: SessionSupervision;
  #terminalSource?: Pick<
    TerminalTracking,
    "counts" | "listen" | "owners" | "runningIDs"
  >;
  #dependencyOwners = new Set<string>();
  #dependencyTask?: Promise<void>;
  #dependencyAbort = new AbortController();
  terminalDependencies(
    source: Pick<
      TerminalTracking,
      "counts" | "listen" | "owners" | "runningIDs"
    >,
  ): void {
    this.#terminalSource = source;
    this.states.terminalOwners(source);
    const changed = (change: TerminalChange) => {
      if (this.#closed || this.#dependencyAbort.signal.aborted) return;
      if (change.changedCheckouts.length) {
        this.summaries.terminalDependencies(change.checkouts);
      }
      for (const id of change.changedSessions) this.#dependencyOwners.add(id);
      if (this.#dependencyTask) return;
      this.#dependencyTask = Promise.resolve().then(async () => {
        const signal = this.#dependencyAbort.signal;
        while (
          this.#dependencyOwners.size && !this.#closed && !signal.aborted
        ) {
          const batch = await runServingTurn(() => {
            if (this.#closed) return;
            const ids: string[] = [];
            const missing: string[] = [];
            for (const id of this.#dependencyOwners) {
              this.#dependencyOwners.delete(id);
              ids.push(id);
              if (
                !this.index.getMetadata(id) && source.counts.sessions.has(id)
              ) {
                missing.push(id);
              }
              if (ids.length >= (this.snapshotRows ?? 128)) break;
            }
            return { ids, missing };
          }, signal);
          if (!batch) return;
          const { ids, missing } = batch;
          if (missing.length) {
            try {
              await this.hydrate?.(missing, signal);
            } catch (cause) {
              if (!signal.aborted) {
                console.error("Terminal owner hydration failed", cause);
              }
            }
          }
          await runServingTurn(() => {
            if (this.#closed) return;
            for (const id of ids) {
              const entry = this.index.getMetadata(id);
              if (entry) this.#observe(entry, entry);
              this.summaries.mark(id);
            }
          }, signal);
        }
      }).catch((cause) => {
        if (!this.#dependencyAbort.signal.aborted) {
          console.error("Terminal owner hydration failed", cause);
        }
      }).finally(() => {
        this.#dependencyTask = undefined;
        if (
          this.#dependencyOwners.size && !this.#closed &&
          !this.#dependencyAbort.signal.aborted
        ) {
          changed({
            ...source.counts,
            changedSessions: [],
            changedCheckouts: [],
          });
        }
      });
    };
    this.#stops.push(source.listen(changed));
    changed({
      ...source.counts,
      changedSessions: [...source.counts.ownedSessions.keys()],
      changedCheckouts: [...source.counts.checkouts.keys()],
    });
  }
  async stopDependencies(): Promise<void> {
    this.#dependencyAbort.abort();
    this.#dependencyOwners.clear();
    await this.#dependencyTask;
    await this.#evidence?.close();
  }
  /** Project-name defaults only admit open sessions in available tasks. */
  sessionIsOpen(id: string): boolean {
    const task = this.index.hierarchy.node(id)?.taskID;
    const entry = this.index.getMetadata(id);
    return !entry?.archived && !entry?.deleted &&
      !!this.#opened.get(this.user)?.has(id) &&
      (!task || !this.#tasks.get(task)?.closed);
  }
  /** Keyed metadata from the retained open projection, not worktree history. */
  *openTaskEntries(): Iterable<IndexMetadata> {
    for (const id of this.#opened.get(this.user)?.keys() ?? []) {
      if (!this.index.hierarchy.node(id)?.taskID) continue;
      const entry = this.index.getMetadata(id);
      if (entry && !entry.archived && !entry.deleted) yield entry;
    }
  }
  /** The last committed Inbox finish still unseen by this principal. */
  transcriptFinish(id: string, after: number): number | undefined {
    const time = this.#finishes.get(id);
    if (
      time !== undefined && time > after &&
      time > this.#seenTerminal(id, this.user)
    ) {
      return time;
    }
  }
  observeTranscriptMarks(changed: () => void): () => void {
    this.#transcriptMarkListeners.add(changed);
    return () => this.#transcriptMarkListeners.delete(changed);
  }
  #notifyTranscriptMarks(): void {
    for (const changed of this.#transcriptMarkListeners) changed();
  }
  sessionOpenMark(id: string): "open" | "closed" | "notOpened" {
    const task = this.index.hierarchy.node(id)?.taskID;
    if (task && this.#tasks.get(task)?.closed) return "closed";
    if (this.sessionIsOpen(id)) return "open";
    return this.stores.seen.explicitlyClosed(this.user, id)
      ? "closed"
      : "notOpened";
  }
  navigationStatus(id: string): import("@otk/protocol").ProjectStatus {
    this.#identity();
    const value = this.states.get(entityKey("session", id));
    return value && value.state !== "none"
      ? value.state
      : value?.dependencies
      ? "dependencies"
      : "none";
  }
  #entityPublication = new Set<string>();
  #entityListeners = new Set<SessionEntityListener>();
  /** Synchronous committed session evidence, independent of browser leases. */
  observeEntities(listener: SessionEntityListener): () => void {
    this.#entityListeners.add(listener);
    return () => this.#entityListeners.delete(listener);
  }
  #notifyEntities(
    upserts: readonly EntityState[],
    removals: readonly SessionEntityRemoval[],
  ): void {
    if (!upserts.length && !removals.length) return;
    this.stores.finishes.db.afterCurrentWrite(() => {
      for (const listener of this.#entityListeners) {
        try {
          listener(upserts, removals);
        } catch (error) {
          this.stores.finishes.db.observerError(error);
        }
      }
    });
  }
  #visibleSessions = new Set<string>();
  #attentionSummary?: (watermark?: number) => readonly AttentionEntry[];
  attentionSource(
    summary: (watermark?: number) => readonly AttentionEntry[],
  ): void {
    this.#attentionSummary = summary;
  }
  /** Session rows follow the view lease. Its scalar settlement edge also
   * drives connection-wide notification channels without acquiring a row. */
  #entities(
    upserts: readonly EntityState[],
    removals: readonly string[],
  ): void {
    this.#publication.entityRevision++;
    for (const value of upserts) {
      const key = entityKey(value.kind, value.id);
      if (
        entityPublishesInSnapshot(
          value,
          (taskID) => !!this.#tasks.get(taskID)?.closed,
        )
      ) {
        this.#entityPublication.add(key);
      } else this.#entityPublication.delete(key);
      if (value.kind === "session") {
        if (entityRetainsVisibility(value)) {
          this.#visibleSessions.add(value.id);
        } else this.#visibleSessions.delete(value.id);
        this.#publication.settlement(value.id, value.evidence?.settlement);
      }
      this.#publication.capture("entities", key);
      this.#publication.entity({
        kind: "upsert",
        key,
        value,
        ...(value.kind === "session" ? { sessionID: value.id } : {}),
      });
    }
    const session = entityKey("session", "");
    for (const key of removals) {
      this.#entityPublication.delete(key);
      if (key.startsWith(session)) {
        const id = key.slice(session.length);
        this.#visibleSessions.delete(id);
        this.#publication.settlement(id);
      }
      this.#publication.capture("entities", key);
      this.#publication.entity({
        kind: "remove",
        key,
        ...(key.startsWith(session)
          ? { sessionID: key.slice(session.length) }
          : {}),
      });
    }
    this.#notifyEntities(
      upserts.filter((value) => value.kind === "session"),
      removals.filter((key) => key.startsWith(session)).map((key) => {
        const id = key.slice(session.length);
        return { id, permanent: !!this.index.getMetadata(id)?.deleted };
      }),
    );
  }
  #user = "";
  readonly states: EntityStates;
  readonly summaries: ProjectSummaries;
  readonly projectOrder: ProjectOrder;
  readonly programs?: ProjectPrograms;
  readonly signing?: SigningFeature;
  #evidence?: ProjectEvidenceReconciler;
  #pendingReactivation = new Set<string>();
  #notices = new Set<(frame: ServerFrame) => void>();
  constructor(
    readonly stores: InboxStores,
    readonly index: IndexStore,
    readonly identity: string | (() => string),
    readonly scan: (templates: readonly string[]) => Promise<string[]> =
      scanProjects,
    readonly promote?: (sessionID: string) => void,
    readonly snapshotRows?: number,
    readonly snapshotPending?: number,
    readonly hydrate?: (
      ids: readonly string[],
      signal?: AbortSignal,
      options?: { mode?: "view"; selected?: string },
    ) => Promise<void>,
    readonly discoveryProject?: (directory: string, active: boolean) => void,
    entityClock?: EntityStates["clock"],
    programContainers?: ProgramContainerRuntime,
    requests?: Parameters<typeof taskCreate>[5],
    evidence?: {
      read: ReadProjectEvidence;
      diagnostic: (error: unknown) => void;
    },
  ) {
    this.taskCreation = taskCreate(
      stores.tasks,
      stores.seen,
      index,
      () => this.user,
      (directory, tx) => this.activate(directory, tx),
      requests,
      (ids, roots) => this.#taskProjection(ids, roots),
      stores.permissions,
    );
    this.#deliveries = stores.finishes.deliveries();
    this.supervision = new SessionSupervision(
      (id) => index.projectInstance(id),
      undefined,
      (id) => this.#deliveries.get(id),
    );
    this.states = new EntityStates(
      this.supervision,
      index,
      (upserts, removals) => this.#entities(upserts, removals),
      entityClock,
      (id) => {
        const entry = this.index.getMetadata(id);
        if (!entry) return;
        this.#observe(entry);
        this.summaries.mark(id);
      },
      (id) =>
        visibleOpenedAt(
          this.index.getMetadata(id),
          this.#opened.get(this.user)?.get(id),
        ),
      (id) => this.index.hierarchy.node(id)?.membership,
      (id) => this.index.hierarchy.directory(id),
      (id) => !!this.#tasks.get(id)?.closed,
      (checkout) => this.#hasOpenTasks(checkout),
      {
        facts: (_directory, leaves) => {
          const owners = this.summaries?.contributors(leaves) ??
            [this.index.defaultInstance];
          const stale = owners.some((id) => this.#instanceStale(id));
          const settling = owners.some((id) =>
            !this.#instanceStale(id) && this.#instanceSettling(id)
          );
          return {
            stale,
            settling,
            knownFinish: () => {
              if (!this.summaries) return undefined;
              let knownFinish = 0;
              for (const id of this.summaries.residentSessionIDs(leaves)) {
                const t = this.#finishes.get(id) ??
                  this.index.getMetadata(id)?.activity?.terminal ?? 0;
                if (t > knownFinish) knownFinish = t;
              }
              const leafSet = new Set(leaves);
              for (const task of this.#tasks.values()) {
                if (!leafSet.has(this.summaries.leaf(task.directory))) continue;
                for (const id of task.sessions) {
                  const t = this.#finishes.get(id) ?? 0;
                  if (t > knownFinish) knownFinish = t;
                }
              }
              return knownFinish > 0 ? knownFinish : undefined;
            },
            lastActivity: () => this.summaries?.lastActivity(leaves),
          };
        },
        persist: (directory, state, since) => {
          this.#persistProjectStatus(directory, state, since);
        },
      },
    );
    const identityOwner = new ProjectIdentity(
      stores.checkouts,
      index.defaultInstance,
    );
    const order = stores.order ?? new ProjectOrderStore(
      stores.projects.db,
      (user, retired, survivor, tx) => {
        this.programs?.mergeExecution(user, retired, survivor, tx);
        this.signing?.merge(retired, survivor, tx);
      },
    );
    this.projectOrder = new ProjectOrder(order, identityOwner);
    this.#stops.push(this.projectOrder.listen((user) => {
      if (user !== this.#user || user !== this.user) return;
      for (const project of this.#stagedProjects.values()) {
        this.#installSavedProject(project);
      }
    }));
    if (stores.programs) {
      const programs = this.programs = new ProjectPrograms(
        stores.programs,
        order,
        identityOwner,
        programContainers,
        (owner) => {
          let sessions = 0;
          const projectSessions: Record<string, number> = Object.create(null);
          for (const entry of index.snapshotEntries()) {
            if (entry.owner !== owner || entry.parentID || entry.deleted) {
              continue;
            }
            sessions++;
            const id = order.alias(this.#user, entry.directory);
            if (id) projectSessions[id] = (projectSessions[id] ?? 0) + 1;
          }
          return { sessions, projectSessions };
        },
        (_user, directory) =>
          this.summaries?.values.get(directory)?.presentation?.name,
        (projectFor) => {
          const roots = new Map<string, number>();
          for (const entry of index.snapshotEntries()) {
            if (
              entry.ownerKind !== "host-custom" || entry.parentID ||
              entry.deleted
            ) {
              continue;
            }
            const id = projectFor(entry.directory);
            if (id) roots.set(id, (roots.get(id) ?? 0) + 1);
          }
          return roots;
        },
      );
      if (stores.signing) {
        this.signing = new SigningFeature(
          stores.signing,
          new SigningPolicy(stores.signing.store, programs),
          () => this.user,
          stores.signingPeers,
        );
      }
      this.#stops.push(
        index.observeInventory(() => programs.inventoryChanged()),
      );
      this.#stops.push(programs.listen((user) => {
        if (user === this.#user) {
          this.states.programs(programs.groups(user));
        }
      }));
    }
    this.#identity();
    this.#tasks = new Map(stores.tasks.list().map((task) => [task.id, task]));
    this.#templates = stores.templates.list();
    this.#policies = stores.projects.policies();
    this.#finishes = new Map(Object.entries(stores.finishes.tokens()));
    for (
      const { user, session, time, opened, openedAt } of stores.seen.tokens()
    ) {
      const marks = this.#seen.get(user) ?? new Map<string, number>();
      marks.set(session, time);
      this.#seen.set(user, marks);
      if (opened) this.#recordOpened(user, session, true, openedAt);
    }
    for (
      const { user, session, time } of stores.seen.latestRunTerminals()
    ) {
      const marks = this.#runSeen.get(user) ?? new Map<string, number>();
      marks.set(session, time);
      this.#runSeen.set(user, marks);
    }
    this.summaries = new ProjectSummaries(
      (id) => ({
        seen: this.#seenTerminal(id, this.user),
        finish: this.#finishes.get(id) ?? 0,
      }),
      (summary) => {
        this.#taskProjects.delete(summary.directory);
        this.#discoveryProject(summary.directory, summary);
        this.#publication.summary(summary.directory, summary);
      },
      (directory) => {
        this.#publication.summary(directory, null);
      },
      this.supervision,
      identityOwner,
      (id) => index.projectInstance(id),
      this.states,
      undefined,
      (directories, revised) => {
        this.projectOrder.admit(this.user, directories, revised);
      },
    );
    this.summaries.seedTaskVersions(stores.tasks.readTaskVersions());
    this.index.hierarchy.configure(
      this.summaries.identity,
      () => [...this.#tasks.values()],
      (id) =>
        entityRequiresVisibility(this.states.get(entityKey("session", id))),
      this.taskCreation.pending,
    );
    if (evidence) {
      let applyingEvidence = 0;
      const applyEvidenceBatch = async (
        batch: readonly ProjectEvidence[],
        current = () => true,
      ): Promise<IdentityChange | undefined> => {
        const active = () => !this.#closed && current();
        while (active()) {
          const change = await identityOwner.serializePreparation(
            "background",
            async () => {
              if (!active()) return undefined;
              const plan = await identityOwner.prepareEvidenceBatch(batch, {
                current: active,
              });
              if (!plan || !identityOwner.isPreparedLearnCurrent(plan)) {
                return undefined;
              }
              return await runServingTurn(() => {
                if (!active() || !identityOwner.isPreparedLearnCurrent(plan)) {
                  return undefined;
                }
                let applied!: IdentityChange;
                applyingEvidence++;
                try {
                  this.states.publicationPacket(() => {
                    applied = identityOwner.finishPreparedLearn(plan);
                    for (const entry of this.summaries.evidence(applied)) {
                      this.index.hierarchy.entry(entry);
                      this.#observe(entry);
                    }
                    if (applied.directories.size && !applied.availabilityOnly) {
                      this.index.hierarchy.invalidate();
                    }
                  });
                } finally {
                  applyingEvidence--;
                }
                return applied;
              });
            },
            active,
          );
          if (change) return change;
        }
        return undefined;
      };
      this.#evidence = new ProjectEvidenceReconciler(
        {
          evidenceRequest: (directory, roster) =>
            identityOwner.evidenceRequest(directory, roster),
          reconcileEvidence: async (facts, current = () => true) =>
            (await applyEvidenceBatch([facts], current)) ??
              { repos: new Set(), directories: new Set() },
          reconcileEvidenceBatch: applyEvidenceBatch,
        },
        evidence.read,
        evidence.diagnostic,
        () => this.#reactivateSettled(),
      );
      const roster = (retryDegradedWatch: boolean) => {
        this.#evidence!.roster(
          this.projectOrder.frame(this.user).projects.flatMap((row) =>
            row.directories
          ),
          retryDegradedWatch,
        );
      };
      this.#stops.push(this.projectOrder.listen((user) => {
        if (user === this.user) roster(applyingEvidence === 0);
      }));
      // Native affiliation can supply fresh recovery hints without changing
      // rank or aliases. Reconcile the changed inputs, not the route they took.
      this.#stops.push(
        identityOwner.listen((changed) => this.#evidence!.recheck(changed)),
      );
      roster(true);
    }
    for (const project of this.#projects.values()) {
      this.summaries.ensure(project.directory);
    }
    for (const entry of index.snapshotEntries()) {
      const { digest: _digest, ...metadata } = entry;
      this.#bindLegacyTerminal(metadata);
      this.summaries.entry(metadata);
    }
    this.projectOrder.admit(
      this.user,
      [...index.snapshotEntries()].map((entry) => entry.directory),
    );
    this.#stops.push(
      index.batchPublications((apply) => this.states.publicationPacket(apply)),
      index.batchStartupFinishes((entries) => this.#prepareFinishes(entries)),
      index.observeCatalogAdmission((entries) =>
        this.#admitCatalogFinishes(entries)
      ),
      index.observeDeliveryWithdrawal((ids) => this.#withdrawDeliveries(ids)),
      index.observeDirectories((directories) =>
        this.projectOrder.admit(this.user, directories)
      ),
      index.observe((entry, previous, delta) => {
        if (
          delta &&
          JSON.stringify(entry.deleted) === JSON.stringify(previous?.deleted)
        ) return;
        this.#observe(entry, previous);
        // A tombstone need not have had a resident EntityState to clean up.
        if (entry.deleted) {
          this.#notifyEntities([], [{ id: entry.id, permanent: true }]);
        }
        const { digest: _digest, ...metadata } = entry;
        for (const affected of this.summaries.entry(metadata)) {
          // The same activity now belongs to its revised checkout projection.
          this.#observe(affected, affected);
        }
        if (previous && entry.parentID !== previous.parentID) {
          this.summaries.refresh();
        }
      }),
      index.observeRemoval((id) =>
        this.#notifyEntities([], [{ id, permanent: true }])
      ),
      index.observeDeparture((id) => {
        this.supervision.forget(id);
        this.summaries.remove(id);
      }),
      index.observeInstanceEviction((instance) => {
        this.summaries.evictInstance(instance);
      }),
      index.observeAuthority((value, instance) => {
        this.summaries.authority(value, instance);
      }),
      index.observeProjectDirectoryAuthority(
        (directory, authority, instance) => {
          this.summaries.directoryAuthority(directory, authority, instance);
        },
      ),
      index.observeSeeds((values, instance, current) => {
        if (current) {
          return this.summaries.seedNative(
            values,
            instance,
            current,
            (affected) => this.#installSeedHierarchy(affected),
            index.diagnostics,
          );
        }
        this.#installSeedHierarchy(this.summaries.seed(values, instance));
      }),
      index.observeProjectMetadata((project, source, instance) =>
        this.summaries.metadata(project, source, instance)
      ),
      stores.projects.listen((change) => {
        this.#identity();
        const pending = this.#projectRanks.get(change.user) ??
          new Set<string>();
        for (const project of change.upsert) {
          const known = this.#policies.find((policy) =>
            policy.user === change.user &&
            policy.directory === project.directory
          );
          if (known) {
            known.inactive = project.inactive;
            known.inactiveAt = project.inactiveAt;
          } else {this.#policies.push({
              user: change.user,
              directory: project.directory,
              inactive: project.inactive,
              ...(project.inactiveAt === undefined
                ? {}
                : { inactiveAt: project.inactiveAt }),
            });}
          if (change.user === this.#user) {
            if (this.#installSavedProject(project)) continue;
          } else if (
            this.projectOrder.committedDirectory(
              change.user,
              project.directory,
            )
          ) {
            continue;
          }
          pending.add(project.directory);
        }
        for (const directory of change.remove) {
          pending.delete(directory);
          this.#policies = this.#policies.filter((p) =>
            p.user !== change.user || p.directory !== directory
          );
          if (change.user === this.#user) {
            this.#stagedProjects.delete(directory);
            if (!this.#projects.delete(directory)) continue;
            this.#publication.capture("projects", directory);
            this.#publication.queue(`project:${directory}`, {
              op: "project.remove",
              directory,
            });
            this.#discoveryProjectFamily(directory);
          }
        }
        if (pending.size) {
          this.#projectRanks.set(change.user, pending);
          this.#admitProjectRanks();
        } else this.#projectRanks.delete(change.user);
        if (change.remove.length) this.#summaryDirectories();
      }),
      stores.finishes.listen(({ session, time, terminal, reconciled }) => {
        // A reentrant write can deliver a newer notification first.
        if (
          terminal === undefined ||
          (!reconciled && time < (this.#finishes.get(session) ?? 0))
        ) {
          return;
        }
        this.#recordFinish(session, time, reconciled);
        this.summaries.mark(session);
        this.#publication.capture("finishes", session);
        this.#publication.queue(`finish:${session}`, {
          op: "finish",
          sessionID: session,
          time,
        }, { sessionID: session });
        this.#notifyTranscriptMarks();
      }),
      stores.seen.listen((change) => {
        const { user, session, time, terminal, opened, openedAt, runID } =
          change;
        if (terminal === undefined) return;
        this.#identity();
        const marks = this.#seen.get(user) ?? new Map<string, number>();
        if (!runID) marks.set(session, time);
        else {
          const runMarks = this.#runSeen.get(user) ?? new Map<string, number>();
          runMarks.set(session, Math.max(runMarks.get(session) ?? 0, time));
          this.#runSeen.set(user, runMarks);
        }
        this.#seen.set(user, marks);
        if (opened !== undefined) {
          this.#recordOpened(user, session, opened, openedAt);
        }
        if (user === this.user) {
          this.summaries.mark(session);
          if (!this.#unseen(session, user)) {
            this.summaries.restoredFinish(session);
          }
          if (!runID) {
            this.#publication.capture("seen", session);
            this.#publication.queue(`seen:${session}`, {
              op: "seen",
              sessionID: session,
              time,
            }, { sessionID: session });
            this.#notifyTranscriptMarks();
          }
        }
      }),
      stores.tasks.listen((change) => {
        this.#publication.taskRevision++;
        this.index.hierarchy.invalidate();
        const changedRoots = new Set<string>();
        const changedDirs = new Set<string>();
        for (const task of change.upsert) {
          const oldTask = this.#tasks.get(task.id);
          const before = oldTask?.sessions ?? [];
          for (const id of before) {
            if (!task.sessions.includes(id)) changedRoots.add(id);
          }
          for (const id of task.sessions) {
            if (!before.includes(id)) changedRoots.add(id);
          }
          if (!!oldTask?.closed !== !!task.closed) {
            for (const id of task.sessions) {
              changedRoots.add(id);
              if (task.closed) this.summaries.restoredFinish(id);
            }
          }
          if (oldTask && oldTask.directory !== task.directory) {
            this.#invalidateTasks(oldTask.directory);
            changedDirs.add(oldTask.directory);
          }
          this.#invalidateTasks(task.directory);
          changedDirs.add(task.directory);
          this.#tasks.set(task.id, task);
          if (!!oldTask?.closed !== !!task.closed) {
            const taskKey = entityKey("task", taskEntityID("task", task.id));
            const taskState = this.states.get(taskKey);
            if (
              taskEntityPublishesGlobally(
                taskState,
                (taskID) => !!this.#tasks.get(taskID)?.closed,
              ) && taskState
            ) {
              this.#publication.entityRevision++;
              this.#entityPublication.add(taskKey);
              this.#publication.capture("entities", taskKey);
              this.#publication.entity({
                kind: "upsert",
                key: taskKey,
                value: taskState,
              });
            } else if (this.#entityPublication.delete(taskKey)) {
              this.#publication.entityRevision++;
              this.#publication.capture("entities", taskKey);
              this.#publication.entity({
                kind: "remove",
                key: taskKey,
              });
            }
          }
          this.#publication.capture("tasks", task.id);
          this.#publication.queue(`task:${task.id}`, {
            op: "task.upsert",
            task,
          }, {
            directory: task.directory,
            taskID: task.id,
          });
        }
        for (const id of change.remove) {
          const task = this.#tasks.get(id);
          for (const root of task?.sessions ?? []) changedRoots.add(root);
          if (task) {
            this.#invalidateTasks(task.directory);
            changedDirs.add(task.directory);
          }
          this.#tasks.delete(id);
          const taskKey = entityKey("task", taskEntityID("task", id));
          if (this.#entityPublication.delete(taskKey)) {
            this.#publication.entityRevision++;
            this.#publication.capture("entities", taskKey);
            this.#publication.entity({
              kind: "remove",
              key: taskKey,
            });
          }
          this.#publication.capture("tasks", id);
          this.#publication.queue(`task:${id}`, { op: "task.remove", id }, {
            directory: task?.directory ?? "",
            taskID: id,
          });
        }
        for (const dir of changedDirs) {
          this.summaries.taskVersion(dir, stores.tasks.taskVersion(dir));
          this.summaries.touch(dir);
        }
        this.states.membershipChanged(changedRoots);
      }),
      stores.templates.listen(({ templates }) => {
        this.#templates = templates;
        this.#publication.queue("templates", {
          op: "templates",
          values: templates,
        });
        void this.#scan();
      }),
    );
    for (const entry of index.snapshotEntries()) this.#observe(entry);
    void this.#scan();
  }
  #parentDirectory(directory: string): string | undefined {
    const leaf = this.summaries.leaf(directory);
    return this.summaries.context(leaf) ??
      this.summaries.identity.topology(leaf)?.parentDirectory;
  }
  #discoveryProject(
    directory: string,
    summary = this.summaries?.values.get(directory),
  ): void {
    const record = this.#projects.get(directory);
    const parent = summary?.topology?.parentDirectory;
    const parentInactive = parent
      ? !!this.#projects.get(parent)?.inactive
      : false;
    const inactive = effectiveProjectInactive({
      topology: summary?.topology,
      inactive: !!record?.inactive,
      policy: record?.policy,
      parentInactive,
    });
    const active = !!(summary?.hasSessions || summary?.locationForms ||
      summary?.dependencies) &&
      (!inactive ||
        summary.status === "working" || summary.status === "blocked" ||
        summary.status === "dependencies" ||
        (summary.unseenCount ?? 0) > 0);
    this.discoveryProject?.(directory, active);
  }
  #discoveryProjectFamily(directory: string): void {
    this.#discoveryProject(directory);
    if (!this.summaries) return;
    for (const [childDir, summary] of this.summaries.values) {
      if (
        childDir !== directory &&
        summary.topology?.parentDirectory === directory
      ) {
        this.#discoveryProject(childDir, summary);
      }
    }
  }
  get user(): string {
    return typeof this.identity === "string" ? this.identity : this.identity();
  }
  approvalAttention(
    permissions: Parameters<SessionSupervision["permissions"]>[0],
    listen: (changed: () => void) => () => void,
    pending: () => Iterable<string>,
  ): void {
    this.supervision.permissions(permissions);
    const changed = () => {
      this.states.publicationPacket(() => {
        for (const id of pending()) this.summaries.mark(id);
      });
    };
    changed();
    this.#stops.push(listen(changed));
  }
  #operation?: {
    value: (target: OperationTarget) => "working" | "blocked" | undefined;
    targets: () => readonly OperationTarget[];
  };
  #operationInput(target: OperationTarget): void {
    const value = this.#operation?.value(target);
    if (target.kind === "session") this.states.operation(target.id, value);
    else {
      this.states.checkoutOperation(this.summaries.leaf(target.id), value);
    }
  }
  /** S22: received OTK operations, borrowed by target session or, without a
   * session, by project directory (P30 shows the ones not yet received). */
  operationAttention(
    value: (target: OperationTarget) => "working" | "blocked" | undefined,
    targets: () => readonly OperationTarget[],
    listen: (changed: (target: OperationTarget) => void) => () => void,
  ): void {
    this.#operation = { value, targets };
    const changed = (target: OperationTarget) => {
      this.#operationInput(target);
      if (target.kind === "session") {
        this.summaries.mark(target.id);
      } else this.summaries.touch(target.id);
    };
    this.#stops.push(listen(changed));
    for (const target of targets()) changed(target);
  }
  locationAttention(
    values: () => Readonly<Record<string, number>>,
    listen: (changed: () => void) => () => void,
  ): void {
    this.summaries.locationForms(values());
    this.#stops.push(listen(() => this.summaries.locationForms(values())));
  }
  #summaryDirectories(): void {
    this.summaries.retain([...this.#projects.keys(), ...this.#discovered]);
  }
  /** Store acknowledgements and WAL bootstrap both use the committed rank gate. */
  #installSavedProject(project: ProjectRecord, notify = true): boolean {
    const { directory } = project;
    if (!this.projectOrder.committedDirectory(this.#user, directory)) {
      this.#stagedProjects.set(directory, project);
      return false;
    }
    this.#stagedProjects.delete(directory);
    this.#projects.set(directory, project);
    // Construction will seed summaries from the initial projection itself.
    if (notify && this.summaries) {
      this.#publication.capture("projects", directory);
      this.#publication.queue(`project:${directory}`, {
        op: "project.upsert",
        project,
      });
      this.#discoveryProjectFamily(directory);
      this.summaries.ensure(directory);
    }
    return true;
  }
  #admitProjectRanks(): void {
    if (this.#closed) return;
    for (const [user, directories] of this.#projectRanks) {
      try {
        this.projectOrder.admit(user, directories);
      } catch (error) {
        this.#settleProjectRanks(user, directories, { error });
        if (!this.#rankRetryQueued && this.#rankRetry === undefined) {
          console.warn(
            "Project order admission failed; retaining committed rows",
            error,
          );
        }
        continue;
      }
      this.#settleProjectRanks(user, directories);
      this.#projectRanks.delete(user);
    }
    if (!this.#projectRanks.size) this.#summaryDirectories();
    else if (!this.#rankRetryQueued && this.#rankRetry === undefined) {
      this.#rankRetryQueued = true;
      queueMicrotask(() => {
        this.#admitProjectRanks();
        this.#rankRetryQueued = false;
        if (this.#closed || !this.#projectRanks.size) return;
        this.#rankRetry = setTimeout(() => {
          this.#rankRetry = undefined;
          this.#admitProjectRanks();
        }, 1000);
      });
    }
  }
  #settleProjectRanks(
    user: string,
    directories: Iterable<string>,
    failure?: RankFailure,
  ): void {
    for (const directory of directories) {
      const key = JSON.stringify([user, directory]);
      const waiters = this.#projectRankWaiters.get(key);
      this.#projectRankWaiters.delete(key);
      for (const settle of waiters ?? []) settle(failure);
    }
  }

  /** Join the first admission attempt triggered by the save, even in direct
   * composition where the committed-store listener runs before save returns. */
  async #saveProjectAndRank(
    ctx: RpcContext,
    principal: string,
    directory: string,
  ): Promise<void> {
    const execution = ctx.execution;
    execution?.signal.throwIfAborted();
    const key = JSON.stringify([principal, directory]);
    const attempt = Promise.withResolvers<RankFailure | undefined>();
    const waiters = this.#projectRankWaiters.get(key) ?? new Set<RankWaiter>();
    const abort = () => attempt.resolve({ error: execution?.signal.reason });
    waiters.add(attempt.resolve);
    this.#projectRankWaiters.set(key, waiters);
    execution?.signal.addEventListener("abort", abort, { once: true });
    try {
      this.activate(directory, undefined, principal);
      execution?.signal.throwIfAborted();
      if (this.#projectRankWaiters.get(key) === waiters) {
        // Recovery can find an already-saved row. Its idempotent activation
        // emits no store notification, so join/requeue that key explicitly.
        if (this.projectOrder.committedDirectory(principal, directory)) {
          this.#settleProjectRanks(principal, [directory]);
        } else {
          const pending = this.#projectRanks.get(principal) ??
            new Set<string>();
          pending.add(directory);
          this.#projectRanks.set(principal, pending);
          this.#admitProjectRanks();
        }
      }
      const failure = await attempt.promise;
      if (failure) {
        const { error } = failure;
        if (
          this.#closed || isCancellation(error) || storageProblem(error)
        ) throw error;
        // Retrying the add would create another native session. Only the
        // independent saved-project admission should retry this rank write.
        throw new ExecutionFailure({
          code: "action.rejected",
          retry: "none",
          facts: {
            outcome: "rejected",
            reason:
              "The project was saved, but its order could not be saved. OTK will retry its order automatically.",
          },
        }, error);
      }
    } finally {
      execution?.signal.removeEventListener("abort", abort);
      waiters.delete(attempt.resolve);
      if (!waiters.size && this.#projectRankWaiters.get(key) === waiters) {
        this.#projectRankWaiters.delete(key);
      }
    }
  }
  async #prepareOpenedWrite(
    ctx: RpcContext,
    sessionID: string,
    opened: boolean,
    task?: TaskOpenWitness,
  ): Promise<OpenedWrite> {
    const hierarchy = this.index.hierarchy;
    const input: OpenedWrite = { sessionID, opened };
    if (!opened) return input;
    const before = hierarchy.node(sessionID)?.membership;
    const taskRevision = this.#publication.taskRevision;
    const legacy = !task && before?.kind === "assigned"
      ? this.#tasks.get(before.taskID)
      : undefined;
    // Old peers cannot send the interaction's witness. Capture the known task
    // before giving up the serving turn, never from a later visibility epoch.
    const captured = task ?? (legacy && {
      id: legacy.id,
      closeRevision: legacy.closeRevision ?? 0,
    });
    const directory = await optionalSessionDirectory(ctx, sessionID);
    if (directory === undefined) return input;
    if (hierarchy.node(sessionID)?.ancestry !== "complete") {
      try {
        await prepareTaskHierarchy(ctx, this.index, sessionID);
      } catch (error) {
        if (isMissingSessionError(error)) return input;
        throw error;
      }
    }
    const member = hierarchy.node(sessionID)?.membership;
    if (member?.kind === "assigned") {
      // If only ancestry was missing for an old peer, the resolution can use
      // the unchanged task projection, not one revised while it waited.
      const unchanged = !captured && (!before || before.kind === "pending") &&
          taskRevision === this.#publication.taskRevision
        ? this.#tasks.get(member.taskID)
        : undefined;
      const witness = captured ?? (unchanged && {
        id: unchanged.id,
        closeRevision: unchanged.closeRevision ?? 0,
      });
      if (witness?.id === member.taskID) {
        input.proof = { root: member.rootID, task: witness };
      }
    } else if (
      member?.kind === "unassigned" && !captured &&
      before?.kind !== "assigned"
    ) {
      input.proof = { root: member.rootID };
    }
    return input;
  }

  #recordOpened(
    user: string,
    session: string,
    opened: boolean,
    at?: number,
  ): void {
    const ids = this.#opened.get(user) ?? new Map<string, number | null>();
    if (opened) ids.set(session, at ?? null);
    else ids.delete(session);
    this.#opened.set(user, ids);
  }
  #identity(): void {
    const user = this.user;
    if (user === this.#user) return;
    this.stores.projects.materialize(user);
    this.#selectPrincipal(user);
    this.projectOrder.admit(user, this.#principalDirectories());
    this.programs?.identityChanged(user);
    this.#refreshPrincipal(user);
  }
  #principalDirectories(): string[] {
    return [
      ...this.#projects.keys(),
      ...this.#stagedProjects.keys(),
      ...this.#discovered,
      ...this.summaries?.values.keys() ?? [],
    ];
  }
  #selectPrincipal(user: string): void {
    this.#user = user;
    this.#projects = new Map();
    this.#stagedProjects.clear();
    for (const project of this.stores.projects.list(user)) {
      this.#installSavedProject(project, false);
    }
    this.#publication.reset();
    this.#entityPublication.clear();
    this.#visibleSessions.clear();
    this.states.reset();
    if (this.stores.projectStatus) {
      const stored = parseStoredProjectStates(
        this.stores.projectStatus.list(user),
      );
      this.#defaultAwaitingStartup =
        !this.#instanceStates.has(this.index.defaultInstance) &&
        [...stored.values()].some((row) => row.state !== "none");
      this.states.loadProjectStates(stored);
    } else {
      this.#defaultAwaitingStartup = false;
    }
  }
  #defaultAwaitingStartup = false;
  #pendingStatusWrites?: Map<
    string,
    { user: string; directory: string; state: ProjectStatus; since: number }
  >;
  #persistProjectStatus(
    directory: string,
    state: ProjectStatus,
    since: number,
  ): void {
    const store = this.stores.projectStatus;
    const user = this.#user;
    if (!store || !user) return;
    const entry = { user, directory, state, since };
    const key = `${user}\0${directory}`;
    if (!store.db.inWrite) {
      // Drop any older queued entry from a just-committed tx so a later
      // post-commit flush cannot overwrite this newer value.
      this.#pendingStatusWrites?.delete(key);
      this.#writeProjectStatusBatch([entry]);
      return;
    }
    let batch = this.#pendingStatusWrites;
    if (!batch) {
      batch = new Map();
      this.#pendingStatusWrites = batch;
      const queued = batch;
      store.db.afterCurrentWrite(
        () => {
          if (this.#pendingStatusWrites === queued) {
            this.#pendingStatusWrites = undefined;
          }
          this.#writeProjectStatusBatch([...queued.values()]);
        },
        () => {
          if (this.#pendingStatusWrites === queued) {
            this.#pendingStatusWrites = undefined;
          }
          this.states.markProjectStatesUnstored(
            [...queued.values()].map((item) => item.directory),
          );
        },
      );
    }
    batch.set(key, entry);
  }
  #writeProjectStatusBatch(
    entries: readonly {
      user: string;
      directory: string;
      state: ProjectStatus;
      since: number;
    }[],
  ): void {
    const store = this.stores.projectStatus;
    if (!store || !entries.length) return;
    try {
      if (entries.length === 1) {
        const { user, directory, state, since } = entries[0];
        store.set(user, directory, state, since);
        return;
      }
      store.db.write((tx) => {
        for (const { user, directory, state, since } of entries) {
          store.set(user, directory, state, since, tx);
        }
      });
    } catch (error) {
      if (error instanceof StorageFailure) {
        store.db.observerError(error);
        this.states.markProjectStatesUnstored(
          entries.map((entry) => entry.directory),
        );
        return;
      }
      throw error;
    }
  }
  #instanceStates = new Map<
    string,
    { state: HarnessState; bootstrapped: boolean; unseenRestored: boolean }
  >();
  #instanceSettling(instance: string): boolean {
    const entry = this.#instanceStates.get(instance);
    if (!entry) {
      return instance === this.index.defaultInstance &&
        this.#defaultAwaitingStartup;
    }
    if (entry.state === "unavailable") return false;
    return !(entry.bootstrapped && entry.unseenRestored);
  }
  #instanceStale(instance: string): boolean {
    if (this.#instanceStates.get(instance)?.state === "unavailable") {
      return true;
    }
    return this.summaries?.isInstanceStale(instance) ?? false;
  }
  instanceConnection(instance: string, state: HarnessState): void {
    if (instance === this.index.defaultInstance) {
      this.#defaultAwaitingStartup = false;
    }
    const availabilityChanged = this.supervision.available(
      state !== "unavailable",
      instance,
    );
    let reconcilePending = false;
    if (state === "connecting" || state === "reconnecting") {
      this.#instanceStates.set(instance, {
        state,
        bootstrapped: false,
        unseenRestored: false,
      });
    } else if (state === "unavailable") {
      this.#instanceStates.set(instance, {
        state,
        bootstrapped: true,
        unseenRestored: true,
      });
      reconcilePending = true;
    } else {
      const entry = this.#instanceStates.get(instance);
      if (entry) {
        entry.state = state;
      } else {
        // An adapter that connects directly without entering connecting,
        // reconnecting, or historyStarted has no async bootstrap pending.
        this.#instanceStates.set(instance, {
          state,
          bootstrapped: true,
          unseenRestored: true,
        });
        reconcilePending = true;
      }
    }
    if (availabilityChanged) this.summaries?.refreshInstance(instance);
    if (reconcilePending) this.states.reconcilePendingProjects();
  }
  historyStarted(instance: string): void {
    if (instance === this.index.defaultInstance) {
      this.#defaultAwaitingStartup = false;
    }
    const entry = this.#instanceStates.get(instance);
    this.#instanceStates.set(instance, {
      state: entry?.state ?? "connecting",
      bootstrapped: false,
      unseenRestored: entry?.unseenRestored ?? false,
    });
  }
  bootstrapComplete(instance: string): void {
    if (instance === this.index.defaultInstance) {
      this.#defaultAwaitingStartup = false;
    }
    const entry = this.#instanceStates.get(instance) ?? {
      state: "connected" as const,
      bootstrapped: false,
      unseenRestored: false,
    };
    entry.bootstrapped = true;
    this.#instanceStates.set(instance, entry);
    if (!this.#instanceSettling(instance)) {
      this.states.reconcilePendingProjects();
    }
  }
  unseenRestored(instance: string): void {
    if (instance === this.index.defaultInstance) {
      this.#defaultAwaitingStartup = false;
    }
    const existing = this.#instanceStates.get(instance);
    const entry = existing ?? {
      state: "connected" as const,
      bootstrapped: true,
      unseenRestored: false,
    };
    entry.unseenRestored = true;
    this.#instanceStates.set(instance, entry);
    if (!this.#instanceSettling(instance)) {
      this.states.reconcilePendingProjects();
    }
  }
  #refreshPrincipal(user: string): void {
    if (this.programs) {
      this.states.programs(this.programs.groups(user));
    }
    for (const target of this.#operation?.targets() ?? []) {
      this.#operationInput(target);
    }
    this.summaries?.refresh();
    this.states.reconcilePendingProjects();
  }
  get(view?: ViewLease, leased?: ReadonlySet<string>): InboxSnapshot {
    this.#identity();
    const directory = view && this.#directory(view);
    if (view && !leased) leased = new Set();
    const selectedTask = (scope: ViewLease): readonly string[] => {
      const task = scope.selected
        ? this.states.taskOf(scope.selected)
        : undefined;
      return task ? [task] : [];
    };
    const taskStates = new Set(
      view
        ? [...this.#listedTasks(view), ...selectedTask(view)]
        : [...this.#taskScopes.values()].flatMap((read) => {
          const scope = read();
          return [...this.#listedTasks(scope), ...selectedTask(scope)];
        }),
    );
    return {
      ...this.#publication.shared(),
      tasks: [
        ...(view
          ? directory ? this.#projectTasks(directory, leased) : []
          : this.#tasks.values()),
      ].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)).map((
        t,
      ) => ({ ...t, sessions: [...t.sessions] })),
      seen: inboxSnapshotRecord(
        leased
          ? [...leased].flatMap((id) => {
            const time = this.#seen.get(this.user)?.get(id);
            return time === undefined ? [] : [[id, time]];
          })
          : this.#seen.get(this.user) ?? [],
      ),
      finishes: inboxSnapshotRecord(
        leased
          ? [...leased].flatMap((id) => {
            const time = this.#finishes.get(id);
            return time === undefined ? [] : [[id, time]];
          })
          : this.#finishes,
      ),
      // Aggregates and retained sessions share the view's revision fence.
      entities: inboxSnapshotRecord(
        leased
          ? [
            ...[
              ...new Set([
                ...this.#entityPublication,
                ...[...taskStates].map((id) => entityKey("task", id)),
                ...[...leased].map((id) => entityKey("session", id)),
                ...(view?.selected
                  ? [entityKey("session", view.selected)]
                  : []),
              ]),
            ].flatMap((key) => {
              const value = this.states.get(key);
              if (!value) return [];
              return [
                [
                  key,
                  value.kind === "session" && value.id === view?.selected
                    ? selectedSessionEntity(this.states, value)
                    : value,
                ] as const,
              ];
            }),
          ]
          : [...this.states.values()].filter(([key, value]) =>
            value.kind !== "task" || this.#entityPublication.has(key) ||
            taskStates.has(value.id)
          ),
      ),
      ...(this.#attentionSummary
        ? { attention: this.#attentionSummary(view?.attentionWatermark) }
        : {}),
    };
  }
  baseline(signal?: AbortSignal): Promise<InboxBaseline> {
    return this.#publication.baseline(signal);
  }
  #maps(): InboxMaps {
    return {
      entities: this.states.values(),

      summaries: this.summaries.values,
      projects: this.#projects,
      tasks: this.#tasks,
      seen: this.#seen.get(this.#user) ?? new Map(),
      finishes: this.#finishes,
    };
  }
  async snapshot(
    signal?: AbortSignal,
  ): Promise<Extract<ServerFrame, { t: "inbox.snapshot" }>> {
    return { t: "inbox.snapshot", ...await this.baseline(signal) };
  }
  listen(listener: (frame: ServerFrame) => void): () => void {
    const stop = this.#publication.listen(listener);
    this.#notices.add(listener);
    return () => {
      stop();
      this.#notices.delete(listener);
    };
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#transcriptMarkListeners.clear();
    this.#entityListeners.clear();
    clearTimeout(this.#rankRetry);
    const cancelled = { error: new DOMException("Inbox closed", "AbortError") };
    for (const waiters of this.#projectRankWaiters.values()) {
      for (const settle of waiters) settle(cancelled);
    }
    this.#projectRankWaiters.clear();
    this.#stagedProjects.clear();
    this.#projectRanks.clear();
    this.#pendingReactivation.clear();
    this.#dependencyAbort.abort();
    void this.#evidence?.close();
    this.states.close();
    this.signing?.close();
    this.programs?.close();
    this.projectOrder.close();
    for (const stop of this.#stops.splice(0)) stop();
    this.#publication.clearListeners();
    this.#notices.clear();
  }
  #newFinish(entry: IndexMetadata): number | undefined {
    const terminal = entry.activity?.terminal;
    if (
      !entry.deleted && terminal &&
      terminal > (this.#finishes.get(entry.id) ?? 0)
    ) {
      return terminal;
    }
  }
  #installSeedHierarchy(entries: readonly IndexMetadata[]): void {
    for (const entry of entries) {
      this.index.hierarchy.entry(entry);
      this.#observe(entry);
    }
    this.index.hierarchy.invalidate();
  }
  #admitCatalogFinishes(entries: readonly IndexMetadata[]): void {
    const prepare = this.#prepareFinishes(entries);
    if (!prepare) return;
    try {
      this.stores.finishes.db.write(prepare);
    } catch (error) {
      if (!(error instanceof StorageFailure)) throw error;
      // Leave the committed projection unchanged. The row observer reports the
      // failure after installing the row, which storage recovery can then replay.
    }
  }
  #withdrawDeliveries(ids: readonly string[]): void {
    for (const id of ids) {
      if (this.#deliveries.delete(id)) this.#withdrawnDeliveries.add(id);
    }
    // A failed deletion stays pending and joins the next finish write.
    this.#admitCatalogFinishes([]);
  }
  #newDelivery(
    entry: IndexMetadata,
    previous: PersistedDeliveryReceipt | undefined,
  ): PersistedDeliveryReceipt | undefined {
    const terminal = entry.activity?.terminal;
    if (entry.deleted || !terminal) return;
    const receipt = provenDeliveryReceipt(entry, terminal, entry.activity);
    if (!receipt) return;
    if (!previous || receipt.terminal > previous.terminal) return receipt;
    if (
      receipt.terminal === previous.terminal &&
      (receipt.parentID !== previous.parentID ||
        (receipt.runID ?? "") !== (previous.runID ?? "") ||
        receipt.receipt !== previous.receipt)
    ) return receipt;
  }
  #prepareFinishes(
    entries: readonly IndexMetadata[],
  ): ((tx: StoreWrite) => void) | undefined {
    const finishes = new Map<string, number>();
    const reconciles = new Map<string, number>();
    const deliveries = new Map<string, PersistedDeliveryReceipt>();
    for (const entry of entries) {
      const previous = deliveries.get(entry.id) ??
        this.#deliveries.get(entry.id);
      const delivery = this.#newDelivery(entry, previous);
      if (delivery) deliveries.set(entry.id, delivery);
      const terminal = this.#newFinish(entry);
      if (terminal !== undefined && terminal > (finishes.get(entry.id) ?? 0)) {
        finishes.set(entry.id, terminal);
        reconciles.delete(entry.id);
        continue;
      }
      if (finishes.has(entry.id)) continue;
      const reconciled = staleRetainedFinish(
        entry,
        this.#finishes.get(entry.id),
        previous,
      );
      if (reconciled !== undefined) {
        reconciles.set(entry.id, reconciled);
      }
    }
    const withdrawn = [...this.#withdrawnDeliveries];
    if (
      !finishes.size && !reconciles.size && !deliveries.size &&
      !withdrawn.length
    ) return;
    const store = this.stores.finishes;
    return (tx) => {
      // Expose the committed packet before calling any per-key listener.
      store.db.afterCommit(tx, () => {
        for (const [id, terminal] of finishes) {
          this.#recordFinish(id, terminal);
        }
        for (const [id, terminal] of reconciles) {
          this.#recordFinish(id, terminal, true);
        }
        for (const id of withdrawn) this.#withdrawnDeliveries.delete(id);
        for (const id of deliveries.keys()) {
          const receipt = store.delivery(id);
          if (receipt) this.#deliveries.set(id, receipt);
        }
      });
      for (const id of withdrawn) store.withdrawDelivery(id, tx);
      for (const [id, receipt] of deliveries) {
        store.observeDelivery(id, receipt, tx);
      }
      for (const [id, terminal] of finishes) store.observe(id, terminal, tx);
      for (const [id, terminal] of reconciles) {
        store.reconcile(id, terminal, tx);
      }
    };
  }
  #observe(
    entry: IndexMetadata,
    previous?: IndexMetadata,
    tx?: StoreWrite,
    acknowledged?: { user: string; sessions: ReadonlySet<string> },
  ): void {
    const s = this.stores;
    this.#bindLegacyTerminal(entry, tx);
    const prepare = this.#prepareFinishes([entry]);
    if (prepare) s.finishes.db.write(prepare, tx);
    if (!this.states.memberOf(entry.id)) {
      this.states.member(entry.id, this.summaries.sessionLeaf(entry));
    }
    const supervision = this.states.session(
      entry,
      this.#seenTerminal(entry.id, this.user),
      this.#finishes.get(entry.id),
    );
    if (
      previous &&
      this.supervision.newAttention(entry, previous, supervision)
    ) {
      const node = this.index.hierarchy.node(entry.id);
      const id = node?.taskID;
      const task = id ? this.#tasks.get(id) : undefined;
      if (task?.closed) {
        const reopen = () => {
          if (
            this.#tasks.get(task.id) === task &&
            this.index.hierarchy.node(entry.id)?.taskID === task.id
          ) {
            s.tasks.reopen(task.id, task.closeRevision ?? 0, entry.id);
          }
        };
        if (tx) s.projects.db.afterCommit(tx, reopen);
        else reopen();
      }
    }
    const active = supervision.nativeActive;
    const unseen = [...new Set([...this.#seen.keys(), this.user])].some((
      user,
    ) => this.#unseen(entry.id, user));
    if (
      !entry.deleted && (active || unseen) &&
      (!previous || previous.status !== entry.status ||
        JSON.stringify(previous.attention) !==
          JSON.stringify(entry.attention) ||
        JSON.stringify(previous.activity) !== JSON.stringify(entry.activity))
    ) {
      const promote = () => this.promote?.(entry.id);
      if (tx) s.projects.db.afterCommit(tx, promote);
      else promote();
    }
    this.#savedReactivation(entry, active, tx, acknowledged);
  }
  #reactivateSettled(): void {
    for (const id of [...this.#pendingReactivation]) {
      const entry = this.index.getMetadata(id);
      if (!entry) this.#pendingReactivation.delete(id);
      else {this.#savedReactivation(
          entry,
          this.supervision.session(
            entry,
            this.#seenTerminal(id, this.user),
            this.#finishes.get(id),
          ).nativeActive,
        );}
    }
  }
  #savedReactivation(
    entry: IndexMetadata,
    active: boolean,
    tx?: StoreWrite,
    acknowledged?: { user: string; sessions: ReadonlySet<string> },
  ): void {
    const targets = this.#reactivationTargets(
      entry,
      active,
      tx ? this.stores.projects.policies() : this.#policies,
      undefined,
      acknowledged,
    );
    for (const { user, directory } of targets) {
      this.stores.projects.reactivate(user, directory, tx);
    }
  }
  #reactivationTargets(
    entry: IndexMetadata,
    active: boolean,
    policies: readonly {
      user: string;
      directory: string;
      inactive: boolean;
      inactiveAt?: number;
    }[],
    terminal?: number,
    acknowledged?: { user: string; sessions: ReadonlySet<string> },
  ): { user: string; directory: string }[] {
    // Joined writes have not published their policy changes yet. Revalidate
    // against that transaction's current rows, using the same activity owner.
    const leaf = this.summaries.sessionLeaf(entry);
    const context = this.summaries.context(leaf);
    // A clone's old root policy remains stored for a later split. Its activity
    // already lifts the group's presentation via the shared entity rollup.
    const targets: { user: string; directory: string }[] = [];
    this.#pendingReactivation.delete(entry.id);
    const effectiveTerminal = Math.max(
      terminal ?? 0,
      this.#finishes.get(entry.id) ?? 0,
      entry.activity?.terminal ?? 0,
    );
    for (const project of policies) {
      const acknowledgedInTx = acknowledged?.user === project.user &&
        acknowledged.sessions.has(entry.id);
      if (
        !entry.deleted &&
        (project.directory === leaf || project.directory === context ||
          project.directory === entry.directory) &&
        project.inactive &&
        (active ||
          (!acknowledgedInTx &&
            finishReactivatesInactiveProject(
              effectiveTerminal,
              project.inactiveAt,
            ) &&
            (terminal === undefined
              ? this.#unseen(entry.id, project.user)
              : this.supervision.observeNative(
                entry,
                this.#seenForRun(entry.id, project.user, entry.activity?.runID),
              ).unseen === true)))
      ) {
        const action = savedProjectReactivation(
          this.#evidence?.state(leaf) ?? "known",
          !!context && this.summaries.identity.grouped(leaf),
        );
        if (action === "defer") this.#pendingReactivation.add(entry.id);
        else if (action === "reactivate") {
          targets.push({ user: project.user, directory: project.directory });
        }
      }
    }
    return targets;
  }
  #legacyTerminal(
    entry: IndexMetadata,
  ): { terminal: number; runID: string } | undefined {
    const evidence = entry.activity, proof = evidence?.legacyAcknowledgement;
    if (
      !entry.deleted && proof && evidence?.terminalOrigin === "historical" &&
      proof.terminal === evidence.terminal && proof.runID === evidence.runID
    ) return proof;
  }
  #bindLegacyTerminal(entry: IndexMetadata, tx?: StoreWrite): void {
    const proof = this.#legacyTerminal(entry);
    if (!proof) return;
    if (
      tx ||
      [...this.#seen.values()].some((marks) =>
        marks.get(entry.id) === proof.terminal
      )
    ) {
      this.stores.seen.bindLegacyTerminal(
        entry.id,
        proof.terminal,
        proof.runID,
        tx,
      );
    }
  }
  /** Creation and successful action bookkeeping share the persisted project owner. */
  activate(directory: string, tx?: StoreWrite, principal = this.user): void {
    const parent = this.#parentDirectory(directory);
    const parentInactive = parent
      ? !!this.stores.projects.find(principal, parent)?.inactive
      : false;
    this.stores.projects.activate(principal, directory, tx, {
      explicitActive: parentInactive,
    });
  }
  async #scan(): Promise<void> {
    const version = ++this.#scanVersion;
    // Retired template results must not survive a new configuration.
    this.#discovered = [];
    this.#discoveryError = "";
    try {
      const paths = await this.scan(this.#templates);
      if (this.#closed || version !== this.#scanVersion) return;
      this.projectOrder.admit(this.user, paths);
      this.#discovered = paths;
      this.#summaryDirectories();
    } catch (error) {
      if (this.#closed || version !== this.#scanVersion) return;
      this.#discoveryError = errorMessage(error);
    }
    this.#publication.queue("discovery", {
      op: "discovery",
      directories: [...this.#discovered],
      ...(this.#discoveryError
        ? {
          failure: {
            code: "discovery.unavailable",
            retry: "new-intent" as const,
            diagnosticID: crypto.randomUUID(),
          },
        }
        : {}),
    });
  }
  async #validateAcknowledgement(
    ctx: RpcContext,
    entries: readonly SeenEntry[],
    options?: { skipOwnedIndexed?: boolean },
  ): Promise<void> {
    const ids = options?.skipOwnedIndexed
      ? acknowledgementValidationIDs(
        entries,
        (id) => this.index.getMetadata(id),
      )
      : entries.flatMap(({ sessionID }) =>
        this.index.getMetadata(sessionID)?.deleted ? [] : [sessionID]
      );
    if (ids.length) await ctx.sessionDirectories(ids);
    if (
      entries.some(({ sessionID, terminal, runID }) =>
        terminal > (this.#finishes.get(sessionID) ?? 0) ||
        (!!runID && terminal <= 0)
      )
    ) throw new HarnessError("params", "Terminal token was not published");
  }

  /** The originating view gets an echo only after its open mark is installed. */
  publishOpened(principal: string, echo: OpenedEcho): void {
    if (principal === this.user) this.#publication.opened(echo);
  }

  #requireAcknowledgementProjection(principal: string): void {
    if (this.#user !== principal) {
      throw new HarnessError("params", "Acknowledgement view changed");
    }
  }

  async #addTrackedProject(
    ctx: RpcContext,
    directory: string,
  ): Promise<AddedProject> {
    const execution = ctx.execution;
    const principal = execution?.principal ?? this.user;
    const needsRank = !this.projectOrder.committedDirectory(
      principal,
      directory,
    );
    if (needsRank) {
      const ready = this.#saveProjectAndRank(ctx, principal, directory);
      await (execution?.wait?.(ready) ?? ready);
    }
    const { projects } = this.stores;
    const save = (tx: StoreWrite): AddedProject => {
      if (!needsRank) this.activate(directory, tx, principal);
      const saved = projects.get(principal, directory);
      const id = this.projectOrder.store.alias(principal, saved.directory);
      return id === undefined ? saved : { ...saved, otkProjectID: id };
    };
    return execution
      ? execution.local(save, projectReceipt.encode)
      : ctx.directStore().write(save);
  }

  async #completeAddedProject(ctx: RpcContext, session: ContentSession) {
    if (session.parentID) {
      throw new HarnessError(
        "params",
        "Created session does not match the captured task",
      );
    }
    const execution = ctx.execution;
    const { directory } = session;
    const principal = execution?.principal ?? this.user;
    const needsRank = !this.projectOrder.committedDirectory(
      principal,
      directory,
    );
    if (needsRank) {
      const ready = this.#saveProjectAndRank(ctx, principal, directory);
      await (execution?.wait?.(ready) ?? ready);
    }
    const { projects, tasks, seen } = this.stores;
    const activate = (tx: StoreWrite) =>
      this.activate(directory, tx, principal);
    function place(tx: StoreWrite) {
      tasks.create(directory, session.title || "New task", [session.id], tx);
      seen.setOpened(principal, session.id, true, tx);
      if (!needsRank) activate(tx);
      return { ...projects.get(principal, directory), sessionID: session.id };
    }
    return execution
      ? execution.local(place, projectSessionReceipt.encode)
      : ctx.directStore().write(place);
  }

  register(rpc: RpcRegistry): void {
    this.taskCreation.register(rpc);
    this.signing?.register(rpc);
    const s = this.stores, user = () => this.user;
    const strings = (p: Record<string, unknown>, name: string): string[] => {
      const values = p[name];
      if (
        !Array.isArray(values) ||
        values.some((v) => typeof v !== "string" || !v.length) ||
        new Set(values).size !== values.length
      ) throw new HarnessError("params", `Expected unique ${name} strings`);
      return values as string[];
    };
    rpc.register("inbox.get", {
      execution: readExecution(() => ({ resource: "inbox" })),
      params: () => undefined,
      handler: (ctx) =>
        this.#views.get(ctx.request?.id ?? "")?.() ??
          this.baseline(ctx.execution?.signal),
    });
    rpc.register("projects.list", {
      execution: readExecution(() => ({ resource: "projects" })),
      params: () => undefined,
      handler: () => {
        this.#identity();
        // The roster uses acknowledged rank, not unranked saved rows.
        return [...this.#projects.values()].sort((a, b) =>
          a.directory === b.directory ? 0 : a.directory < b.directory ? -1 : 1
        ).map((project) => ({ ...project }));
      },
    });
    const savedOrder = () => {
      const order = this.projectOrder.frame(user());
      return { revision: order.revision, projection: { order } };
    };
    this.programs?.register(
      rpc,
      user,
      () => this.projectOrder.revision,
      () => this.projectOrder.frame(user()),
    );
    rpc.register("projects.move", {
      execution: localResultExecution(
        (p: ProjectMove) => ({ resource: `project-order:${p.id}` }),
        orderMoveReceipt,
        savedOrder,
      ),
      params(p): ProjectMove {
        const id = text(p, "id")!;
        const before = text(p, "before", true), after = text(p, "after", true);
        if (
          (before === undefined) === (after === undefined) || before === "" ||
          after === ""
        ) {
          throw new HarnessError(
            "params",
            "Expected exactly one project move target",
          );
        }
        return before !== undefined ? { id, before } : { id, after: after! };
      },
      handler: (ctx, p) => {
        localWrite(ctx, (tx) => {
          this.projectOrder.move(user(), p, tx);
          return true as const;
        }, orderMoveReceipt);
        return savedOrder();
      },
    });
    rpc.register("projects.add", {
      execution: {
        ...localExecution(
          (p: { directory: string; create: boolean }) => ({
            directory: p.directory,
          }),
          projectReceipt,
        ),
        checkpoint: (receipt) =>
          receipt.kind === createdReceipt.kind
            ? createdReceipt.validate(receipt)
            : receipt.kind === projectSessionReceipt.kind
            ? projectSessionReceipt.validate(receipt)
            : projectReceipt.validate(receipt),
        completion: (receipt) =>
          receipt.kind === projectSessionReceipt.kind
            ? projectSessionReceipt.validate(receipt)
            : projectReceipt.validate(receipt),
        recover: async (ctx, record, execution) => {
          if (record.receipt_kind === projectReceipt.kind) {
            return {
              state: "complete",
              result: projectReceipt.restore(record),
            };
          }
          // Pre-upgrade recovery: preserve receipt handling for native-session
          // projects.add rows written before project-only Add project.
          if (record.receipt_kind === projectSessionReceipt.kind) {
            const value = projectSessionReceipt.restore(record);
            requireSessionSource(receiptTarget(ctx, record), value.sessionID);
            return {
              state: "complete",
              result: value,
            };
          }
          if (record.receipt_kind === createdReceipt.kind) {
            const value = createdReceipt.restore(record);
            requireSessionSource(
              receiptTarget(ctx, record),
              value.id,
              value.parentID,
            );
            return {
              state: "complete",
              result: await this.#completeAddedProject(
                { ...ctx, execution },
                value,
              ),
            };
          }
          return {
            state: "pending",
            progress: { phase: "reconciling", code: "checking-outcome" },
          };
        },
      },
      params: (p) => {
        if (p.create !== undefined && typeof p.create !== "boolean") {
          throw new HarnessError("params", "Expected create boolean");
        }
        if (p.directory === undefined && p.name !== undefined) {
          return {
            directory: resolveProjectDirectoryFromTemplates(
              validateProjectName(p.name),
              this.#templates,
            ),
            create: p.create !== false,
          };
        }
        return {
          directory: projectDirectoryParam(p.directory),
          create: p.create === true,
        };
      },
      handler: async (ctx, p) => {
        const ready = ensureProjectDirectory(p.directory, p.create);
        await (ctx.execution?.wait?.(ready) ?? ready);
        return await this.#addTrackedProject(ctx, p.directory);
      },
    });
    rpc.register("projects.inactive", {
      execution: localExecution(
        (p: { directory: string }) => ({ directory: p.directory }),
        projectReceipt,
      ),
      params(p) {
        if (typeof p.inactive !== "boolean") {
          throw new HarnessError("params", "Expected inactive boolean");
        }
        return {
          directory: projectPath(text(p, "directory")!),
          inactive: p.inactive,
        };
      },
      handler: (ctx, p) =>
        localWrite(ctx, (tx) => {
          const principal = user();
          const matchesCheckout = (checkout: string) =>
            checkout === p.directory ||
            this.summaries.context(checkout) === p.directory ||
            this.summaries.identity.topology(checkout)?.parentDirectory ===
              p.directory;
          const members = [...this.index.values()].filter((entry) => {
            const leaf = this.summaries.sessionLeaf(entry);
            return entry.directory === p.directory || matchesCheckout(leaf);
          });
          let acknowledged:
            | { user: string; sessions: ReadonlySet<string> }
            | undefined;
          if (p.inactive) {
            const evaluated = new Set<string>();
            const candidates: Array<
              Parameters<typeof projectDeactivationAcknowledgements>[0][number]
            > = [];
            const considerEntry = (
              entry: NonNullable<ReturnType<IndexStore["getMetadata"]>>,
            ) => {
              if (evaluated.has(entry.id)) return;
              evaluated.add(entry.id);
              const verdict = this.supervision.session(
                entry,
                this.#seenTerminal(entry.id, principal),
                this.#finishes.get(entry.id),
              );
              candidates.push({
                session: entry.id,
                active: verdict.nativeActive,
                unseen: !entry.deleted && !entry.archived &&
                  verdict.unseen === true,
                terminal: verdict.terminal,
                runID: verdict.runID,
              });
            };
            for (const entry of members) considerEntry(entry);
            const extraIDs = new Set(
              this.states.restoredFinishesMatching(matchesCheckout),
            );
            for (const task of this.#tasks.values()) {
              if (matchesCheckout(this.summaries.leaf(task.directory))) {
                for (const id of task.sessions) extraIDs.add(id);
              }
            }
            const unhydratedAcks: { session: string; terminal: number }[] = [];
            for (const session of extraIDs) {
              if (evaluated.has(session)) continue;
              const entry = this.index.getMetadata(session);
              if (entry) {
                considerEntry(entry);
                continue;
              }
              const terminal = this.#finishes.get(session) ?? 0;
              if (Number.isSafeInteger(terminal) && terminal > 0) {
                unhydratedAcks.push({ session, terminal });
              }
            }
            const allAcks = [
              ...projectDeactivationAcknowledgements(candidates),
              ...unhydratedAcks,
            ];
            if (allAcks.length) {
              s.seen.acknowledgeMany(principal, allAcks, tx);
              acknowledged = {
                user: principal,
                sessions: new Set(allAcks.map(({ session }) => session)),
              };
            }
            for (const row of s.projects.list(principal)) {
              if (
                row.directory !== p.directory &&
                matchesCheckout(row.directory) &&
                !row.inactive &&
                row.policy === "active"
              ) {
                s.projects.clearActiveOverride(principal, row.directory, tx);
              }
            }
            s.projects.inactive(principal, p.directory, true, tx);
          } else {
            const parent = this.#parentDirectory(p.directory);
            const parentInactive = parent
              ? !!s.projects.find(principal, parent)?.inactive
              : false;
            s.projects.inactive(principal, p.directory, false, tx, {
              explicitActive: parentInactive,
            });
          }
          for (const entry of members) {
            this.#observe(entry, undefined, tx, acknowledged);
          }
          return s.projects.get(principal, p.directory);
        }, projectReceipt),
    });
    rpc.register("projects.visit", {
      execution: localExecution(
        (p: { directory: string }) => ({ directory: p.directory }),
        visitReceipt,
      ),
      params(p) {
        if (p.active !== undefined && typeof p.active !== "boolean") {
          throw new HarnessError("params", "Expected active boolean");
        }
        return {
          directory: projectPath(text(p, "directory")!),
          active: p.active === true,
        };
      },
      handler: (ctx, p) =>
        localWrite(ctx, (tx) => {
          if (p.active) this.activate(p.directory, tx);
          return s.projects.find(user(), p.directory)
            ? s.projects.visit(user(), p.directory, tx)
            : null;
        }, visitReceipt),
    });
    rpc.register("projects.scan", {
      execution: readExecution(() => ({ resource: "project-discovery" })),
      params: () => undefined,
      handler: (ctx) => scanProjects(s.templates.list(), ctx.execution?.signal),
    });
    rpc.register("projects.templates", {
      execution: localExecution(
        () => ({ resource: "project-templates" }),
        templatesReceipt,
      ),
      params: (p) => strings(p, "templates").map(pathTemplate),
      handler: (ctx, templates) =>
        localWrite(
          ctx,
          (tx) => s.templates.set(templates, tx),
          templatesReceipt,
        ),
    });
    registerInboxTasks(rpc, s, user, strings, {
      index: this.index,
      tasks: this.#tasks,
      taskProjection: (ids, roots) => this.#taskProjection(ids, roots),
      opened: this.#opened,
      directory: (view) => this.#directory(view),
    });
    rpc.register("sessions.seen", {
      execution: {
        ...preparedLocalExecution(
          (p: { sessionID: string; terminal: number }) => ({
            sessionID: p.sessionID,
          }),
          seenReceipt,
        ),
        taskProjection: (record) =>
          record.scope_session &&
            record.receipt_kind === seenReceipt.kind &&
            record.receipt_json !== null &&
            seenReceipt.restore(record) > 0
            ? this.#acknowledgementProjection([record.scope_session])
            : undefined,
      },
      params: (p) => {
        if (!Number.isSafeInteger(p.terminal) || Number(p.terminal) < 0) {
          throw new HarnessError("params", "Expected terminal token");
        }
        return {
          sessionID: sessionID(p)!,
          terminal: Number(p.terminal),
          runID: text(p, "runID", true),
        };
      },
      handler: async (ctx, { sessionID: id, terminal, runID }) => {
        const principal = ctx.execution?.principal ?? user();
        this.#requireAcknowledgementProjection(principal);
        // The request captures the exact published run before validation can
        // suspend. A replay for a successor, guessed key, or stale view can
        // never turn into an acknowledgement of the current execution.
        const value = this.states.get(entityKey("session", id));
        const matching = value?.terminal === terminal && value?.runID === runID;
        let entries = (runID || value?.runID) && !matching
          ? []
          : [{ sessionID: id, terminal, runID }];
        try {
          if (!entries.length) await ctx.sessionDirectory(id);
          await this.#validateAcknowledgement(ctx, entries);
        } catch (error) {
          if (!isMissingSessionError(error)) throw error;
          entries = [];
        }
        return localWrite(
          ctx,
          (tx) => acknowledgeSessions(s.seen, principal, entries, tx)[0] ?? 0,
          seenReceipt,
        );
      },
    });
    rpc.register("sessions.opened", {
      execution: {
        ...preparedLocalExecution(
          (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
          openedReceipt,
        ),
        ordering: "target",
      },
      params: (p) => {
        if (typeof p.opened !== "boolean") {
          throw new HarnessError("params", "Expected opened boolean");
        }
        return {
          sessionID: sessionID(p)!,
          opened: p.opened,
          task: parseTaskOpenWitness(p.task),
        };
      },
      handler: async (ctx, { sessionID, opened, task }) => {
        const principal = ctx.execution?.principal ?? user();
        const input = await this.#prepareOpenedWrite(
          ctx,
          sessionID,
          opened,
          task,
        );
        return localWrite(ctx, (tx) => {
          const result = writeSessionOpened(
            s.tasks,
            s.seen,
            tx,
            input,
            principal,
          );
          const request = ctx.execution?.key;
          if (request && result === opened) {
            s.seen.db.afterCommit(tx, () => {
              this.publishOpened(principal, {
                sessionID,
                request: { clientID: request.clientID, key: request.key },
              });
            });
          }
          return result;
        }, openedReceipt);
      },
    });
    rpc.register("sessions.acknowledge", {
      execution: {
        ...preparedLocalExecution(
          (p: AcknowledgeScope) =>
            p.scope === "helpers"
              ? { resource: p.task }
              : { sessionID: p.sessionID },
          acknowledgeReceipt,
        ),
        taskProjection: (record) => {
          if (
            record.receipt_kind !== acknowledgeReceipt.kind ||
            record.receipt_json === null
          ) return undefined;
          const { sessions } = acknowledgeReceipt.restore(record);
          return this.#acknowledgementProjection(
            sessions.map(({ sessionID }) => sessionID),
            record.scope_resource ?? undefined,
          );
        },
      },
      params: (p): AcknowledgeScope => {
        if (p.scope === "helpers") {
          return { scope: "helpers", task: text(p, "task")! };
        }
        if (p.scope === "subtree") {
          return { scope: "subtree", sessionID: sessionID(p)! };
        }
        throw new HarnessError("params", "Expected helpers or subtree scope");
      },
      handler: async (ctx, p) => {
        const principal = ctx.execution?.principal ?? user();
        if (p.scope === "subtree") {
          const rootMeta = this.index.getMetadata(p.sessionID);
          if (
            !rootMeta || rootMeta.deleted || rootMeta.owner === undefined ||
            !rootMeta.directory
          ) {
            await ctx.sessionDirectory(p.sessionID);
          }
        }
        this.#requireAcknowledgementProjection(principal);
        const ids = p.scope === "helpers"
          ? this.states.finishedHelpers(p.task)
          : this.states.subtree(p.sessionID);
        if (!ids) throw new HarnessError("params", "Task not found");
        const sessions = ids.flatMap((sessionID) => {
          const value = this.states.get(entityKey("session", sessionID));
          return value?.counts.unseen && value.terminal
            ? [{
              sessionID,
              terminal: value.terminal,
              ...(value.runID ? { runID: value.runID } : {}),
            }]
            : [];
        });
        try {
          await this.#validateAcknowledgement(ctx, sessions, {
            skipOwnedIndexed: true,
          });
        } catch (error) {
          if (p.scope !== "helpers" || !isMissingSessionError(error)) {
            throw error;
          }
          // A vanished legacy helper cannot block local acknowledgement, but
          // its terminal must still have been published.
          if (
            sessions.some(({ sessionID, terminal, runID }) =>
              terminal > (this.#finishes.get(sessionID) ?? 0) ||
              (!!runID && terminal <= 0)
            )
          ) {
            throw new HarnessError(
              "params",
              "Terminal token was not published",
            );
          }
        }
        return localWrite(ctx, (tx) => {
          acknowledgeSessions(s.seen, principal, sessions, tx);
          // D91: acknowledging a run is not closing the session.
          return { sessions };
        }, acknowledgeReceipt);
      },
    });
    rpc.register("sessions.finishes", {
      execution: readExecution(() => ({ resource: "session-finishes" })),
      params: () => undefined,
      handler: (ctx) => {
        const ids = ctx.request?.entries?.();
        return ids
          ? Object.fromEntries(
            [...this.#finishes].filter(([id]) => ids.has(id)),
          )
          : s.finishes.tokens();
      },
    });
  }
}

/** Activity is projected immediately; only the saved policy needs proven placement. */
export function savedProjectReactivation(
  evidence: ProjectEvidenceState,
  groupedClone: boolean,
): "defer" | "keep" | "reactivate" {
  if (evidence === "pending") return "defer";
  return evidence === "known" && !groupedClone ? "reactivate" : "keep";
}
