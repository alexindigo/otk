// SPDX-License-Identifier: LGPL-3.0-only
import {
  aggregateTransition,
  archiveEntityID,
  type ComposerLinkState,
  contributingProjectLeaves,
  type DiscoveredRoot,
  discoveredRoot,
  type EntityCounts,
  entityKey,
  type EntityState,
  HELPER_LAMP_ORDER,
  HELPER_LAMP_STATE,
  type HierarchySession,
  type IndexMetadata,
  isCheckoutArchived,
  type ProjectStatus,
  type ProjectSummary,
  rollupStatus,
  type RunningShells,
  sessionAncestors,
  type SessionEvidence,
  shellTransition,
  taskEntityID,
  type TaskHelpers,
} from "@otk/protocol";
import type { SessionInputs, SessionSupervision } from "./supervision.ts";
import {
  AncestorActivity,
  emptyLiveWork,
  equalCounts,
  type LiveWork,
} from "./ancestor-activity.ts";
import {
  type TaskHelperEvidence,
  taskHelperEvidence,
  type TaskHelperGroups,
  TaskHelperRoster,
} from "./task-helpers.ts";
import type { TerminalTracking } from "../terminals/tracking.ts";
import {
  decideProjectStateSince,
  type ProjectStateTracker,
  type StoredProjectState,
} from "./project-state-since.ts";

export const PERMISSION_GRACE_MS = 2000;

export function sessionTerminals(
  inventory: Pick<TerminalTracking, "counts"> | undefined,
  sessionID: string,
): NonNullable<EntityState["terminals"]> {
  return {
    count: inventory?.counts.ownedSessions.get(sessionID) ?? 0,
    running: inventory?.counts.sessions.get(sessionID) ?? 0,
  };
}

interface EntityClock {
  now(): number;
  wallNow?(): number;
  set(run: () => void, delay: number): unknown;
  clear(timer: unknown): void;
}
type PermissionWake = { at: number; timer?: unknown };
type PermissionSlot = { kind: "active" } | { kind: "holding"; until: number };

/** A display reservation is not evidence that a request is actionable. */
export function permissionSlot(
  previous: PermissionSlot | undefined,
  active: boolean,
  now: number,
  through: number,
  next: number,
): { slot?: PermissionSlot; wake: number } {
  if (active) return { slot: { kind: "active" }, wake: next };
  const until = previous?.kind === "active"
    ? now + PERMISSION_GRACE_MS
    : previous?.until;
  if (until === undefined) return { wake: next };
  const candidate = Number.isFinite(next) && next - PERMISSION_GRACE_MS < until;
  if (through >= until && !candidate) return { wake: next };
  return {
    slot: { kind: "holding", until },
    wake: candidate ? next : Math.min(next, until),
  };
}
const systemClock: EntityClock = {
  now: () => performance.now(),
  wallNow: () => Date.now(),
  set: (run, delay) => setTimeout(run, delay),
  clear: (timer) => clearTimeout(timer as number),
};

/** Session family facts the owner borrows; it never scans the catalog. */
export interface EntityFamily {
  /** The ancestry owner may know scalar identities before index publication. */
  hierarchy?: { identity(id: string): HierarchySession | undefined };
  requestID?(
    session: string,
    kind: "permission" | "question",
    id: string,
  ): string;
  getMetadata(id: string): IndexMetadata | undefined;
  ancestors(id: string): readonly string[];
  descendants(id: string): ReadonlySet<string>;
}

/** A member's contribution to the counts: itself, by its own state. */
function own(state: ProjectStatus, unseen: boolean): EntityCounts {
  return {
    blocked: state === "blocked" ? 1 : 0,
    working: state === "working" ? 1 : 0,
    finished: state === "finished" ? 1 : 0,
    unseen: unseen ? 1 : 0,
  };
}

/** The roster orders keyed evidence; the entity owner alone assigns lamps. */
function helperResult(groups: TaskHelperGroups): TaskHelpers {
  const { running, needsYou, finished, opened } = groups;
  const lamps: NonNullable<TaskHelpers["lamps"]>["groups"] = {
    running: { state: running.length ? HELPER_LAMP_STATE.running : "none" },
    needsYou: {
      state: needsYou.length ? HELPER_LAMP_STATE.needsYou : "none",
    },
    finished: {
      state: finished.length ? HELPER_LAMP_STATE.finished : "none",
    },
    ...(opened.length ? { opened: { state: HELPER_LAMP_STATE.opened } } : {}),
  };
  return {
    counts: {
      running: running.length,
      needsYou: needsYou.length,
      finished: finished.length,
      ...(opened.length ? { opened: opened.length } : {}),
    },
    lamps: {
      all: {
        state: rollupStatus(
          lamps.running.state,
          lamps.needsYou.state,
          lamps.finished.state,
        ),
      },
      groups: lamps,
    },
    ids: HELPER_LAMP_ORDER.flatMap((kind) => groups[kind].map(({ id }) => id)),
  };
}

const emptyTaskHelpers = helperResult({
  running: [],
  needsYou: [],
  finished: [],
  opened: [],
});

/** Members of an aggregate by state; graced counts members blocked only by a
 * permission, and requests holds those permissions' identities, so an
 * aggregate shares its members' per-request grace (addendum 1). */
interface Tally {
  counts: EntityCounts;
  dependencies: number;
  graced: number;
  requests: Map<string, number>;
  runStarts: Map<number, number>;
  finishTimes: Map<number, number>;
}
/** One session's share of its aggregates. */
interface Contribution {
  counts: EntityCounts;
  dependencies: number;
  graced: number;
  requests: readonly string[];
  runStartedAt?: number;
  finishedAt?: number;
}
export type CheckoutFinishBucket = "direct" | "unlisted" | "suppressed";

/** Classify a session's finished/unseen eligibility for checkout rollups.
 * Open tasks and visible Discovered tabs always contribute directly; closed
 * tasks never contribute; unlisted sessions only contribute when the checkout
 * has no open tasks (idle projects). Live work/blockers are never suppressed. */
export function sessionCheckoutFinishBucket(
  assignment: Pick<TaskAssignment, "key" | "closed"> | undefined,
  inDiscovered: boolean,
): CheckoutFinishBucket {
  if (assignment?.closed) return "suppressed";
  if (assignment?.key.startsWith("task/") || inDiscovered) return "direct";
  return "unlisted";
}

/** Closed-task and unlisted historical finishes must not color project lamps
 * yellow when no visible task/discovered tab is yellow. Live work/blockers
 * remain intact. */
export function checkoutContribution(
  contribution: Contribution,
  suppressFinished: boolean,
): Contribution {
  if (
    !suppressFinished ||
    (!contribution.counts.finished && !contribution.counts.unseen)
  ) {
    return contribution;
  }
  return {
    ...contribution,
    finishedAt: undefined,
    counts: {
      ...contribution.counts,
      finished: 0,
      unseen: 0,
    },
  };
}

interface TaskAssignment {
  key: string;
  ownerDirectory?: string;
  closed?: boolean;
}

/** Keep explicit targets even if they need a tombstone. Implicit rollups must
 * have a state; an absent candidate does not prove there was an entity. */
export function collectAffectedEntityKeys(input: {
  sessions: readonly string[];
  taskID?: string;
  candidates: Iterable<string>;
  hasState(key: string): boolean;
}): string[] {
  const keys = new Set(input.sessions.map((id) => entityKey("session", id)));
  if (input.taskID) keys.add(entityKey("task", input.taskID));
  for (const key of input.candidates) {
    if (input.hasState(key)) keys.add(key);
  }
  return [...keys];
}
type AssignmentIdentity = Pick<
  HierarchySession,
  "directory" | "parentID" | "taskCreateMarker"
>;
function tally(): Tally {
  return {
    counts: own("none", false),
    dependencies: 0,
    graced: 0,
    requests: new Map(),
    runStarts: new Map(),
    finishTimes: new Map(),
  };
}
function add(target: Tally, value: Contribution | Tally, sign: 1 | -1): void {
  target.counts.blocked += sign * value.counts.blocked;
  target.counts.working += sign * value.counts.working;
  target.counts.finished += sign * value.counts.finished;
  target.counts.unseen += sign * value.counts.unseen;
  target.dependencies += sign * value.dependencies;
  target.graced += sign * value.graced;
  const requests = value.requests instanceof Map
    ? [...value.requests]
    : value.requests.map((id) => [id, 1] as const);
  for (const [id, count] of requests) {
    const next = (target.requests.get(id) ?? 0) + sign * count;
    if (next) target.requests.set(id, next);
    else target.requests.delete(id);
  }
  const starts = "runStarts" in value
    ? value.runStarts
    : value.runStartedAt === undefined
    ? []
    : [[value.runStartedAt, 1] as const];
  for (const [at, count] of starts) {
    const next = (target.runStarts.get(at) ?? 0) + sign * count;
    if (next) target.runStarts.set(at, next);
    else target.runStarts.delete(at);
  }
  const finishes = "finishTimes" in value
    ? value.finishTimes
    : value.finishedAt === undefined
    ? []
    : [[value.finishedAt, 1] as const];
  for (const [at, count] of finishes) {
    const next = (target.finishTimes.get(at) ?? 0) + sign * count;
    if (next) target.finishTimes.set(at, next);
    else target.finishTimes.delete(at);
  }
}

/** Decision 62: the one per-user state of every entity, updated from signals.
 * Session state is SessionSupervision's verdict; every indicator derives from
 * the published EntityState, never from a second interpretation. */
export class EntityStates {
  #permissions = new Map<
    string,
    {
      due: Map<string, number>;
      through: number;
      slot?: PermissionSlot;
      wake?: PermissionWake;
      refresh: () => void;
    }
  >();
  #states = new Map<string, EntityState>();
  /** Own counts of each live session, for its ancestors' descendant evidence. */
  #own = new Map<string, EntityCounts>();
  #restoredFinishes = new Map<
    string,
    {
      checkout: string;
      bucket: "direct" | "unlisted";
      task?: string;
      finishedAt?: number;
    }
  >();
  #unlistedCheckoutFinishes = new Map<
    string,
    { finished: number; unseen: number; finishTimes: Map<number, number> }
  >();
  #projectTrackers = new Map<string, ProjectStateTracker>();
  #ancestorActivity = new AncestorActivity(
    (id) => this.family.ancestors(id),
    (id) => this.#own.get(id),
    own("none", false),
  );
  #sessionWork = new Map<
    string,
    { own: LiveWork; helpers: LiveWork; all: LiveWork }
  >();
  /** Sessions whose only blocker is a permission, with those requests. */
  #graced = new Map<string, readonly string[]>();
  /** Placement from ProjectSummaries, independent of task ancestry (D84). */
  #checkoutOf = new Map<string, string>();
  #checkoutTallies = new Map<string, Tally>();
  /** Which tasks a checkout can navigate to, not proof of local activity. */
  #listed = new Map<string, Map<string, number>>();
  #programProjects = new Map<string, readonly string[]>();
  #programOf = new Map<string, string>();
  #listingRevision = 0;
  #forms = new Map<string, number>();
  #checkoutDependencies = new Map<string, number>();
  #terminalInventory?: Pick<TerminalTracking, "counts" | "runningIDs">;
  #leaves = new Map<string, readonly string[]>();
  #projectsOf = new Map<string, Set<string>>();
  #placement = new Map<
    string,
    Pick<ProjectSummary, "directory" | "archived" | "availability" | "topology">
  >();
  #archiveOf = new Map<string, string>();
  #archiveLeaves = new Map<string, Set<string>>();
  /** D69/D70: one partition over native ancestry, independent of all views. */
  #assignments = new Map<string, TaskAssignment>();
  /** Last observed ancestry inputs, including ancestors without an EntityState. */
  #assignmentIdentities = new Map<string, AssignmentIdentity>();
  /** A row blocked on ancestry waits only on the first missing edge endpoint. */
  #assignmentBlocker = new Map<string, string>();
  #assignmentWaiters = new Map<string, Set<string>>();
  /** Only currently running helpers, indexed by their explicit task owner. */
  #runningHelpers = new Map<string, Set<string>>();
  #discoveredOf = new Map<string, string>();
  #discoveredRoots = new Map<string, Map<string, DiscoveredRoot>>();
  #members = new Map<string, Map<string, number>>();
  #taskJoinOrder = 0;
  #taskTallies = new Map<string, Tally>();
  #helperEvidence = new Map<string, TaskHelperEvidence>();
  #taskRosters = new Map<string, TaskHelperRoster>();
  #global = tally();
  /** S22: received OTK operations by target session. */
  #operations = new Map<string, "blocked">();
  /** S22: received operations without a session, by checkout directory. */
  #checkoutOperations = new Map<string, "working" | "blocked">();
  constructor(
    readonly supervision: SessionSupervision,
    readonly family: EntityFamily,
    readonly publish: (
      upserts: readonly EntityState[],
      removals: readonly string[],
    ) => void,
    readonly clock: EntityClock = systemClock,
    readonly onPermissionDeadline?: (id: string) => void,
    readonly openedByUser: (id: string) => number | null | undefined = () =>
      undefined,
    readonly membership: (
      id: string,
    ) => import("@otk/protocol").TaskMembership | undefined = () => undefined,
    readonly rootDirectory: (id: string) => string | undefined = (id) =>
      family.getMetadata(id)?.directory,
    readonly taskClosed: (id: string) => boolean = () => false,
    readonly hasOpenTasks: (checkout: string) => boolean = () => false,
    readonly projectStateOptions?: {
      facts?(directory: string, leaves: readonly string[]): {
        knownFinish?: () => number | undefined;
        lastActivity?: () => number | undefined;
        stale?: boolean;
        settling?: boolean;
      };
      persist?(directory: string, state: ProjectStatus, since: number): void;
    },
    readonly onListingChanged?: () => void,
  ) {}
  /** Seed persisted per-user project state-since rows (pending until startup settles). */
  loadProjectStates(rows: ReadonlyMap<string, StoredProjectState>): void {
    this.#projectTrackers.clear();
    for (const [directory, stored] of rows) {
      this.#projectTrackers.set(directory, { stored, pending: true });
    }
  }
  /** Re-evaluate pending/unsettled projects once startup facts and grace windows finish. */
  reconcilePendingProjects(): void {
    const upserts: EntityState[] = [];
    for (const directory of this.#leaves.keys()) {
      const tracker = this.#projectTrackers.get(directory);
      if (tracker?.pending || (tracker && !tracker.stored)) {
        this.#project(directory, upserts);
      }
    }
    if (upserts.length) this.publish(upserts, []);
  }
  /** Mark rolled-back project status writes as not stored so the next
   * observation (including of the same state) persists them. */
  markProjectStatesUnstored(directories: Iterable<string>): void {
    for (const directory of directories) {
      const tracker = this.#projectTrackers.get(directory);
      if (!tracker) continue;
      this.#projectTrackers.set(directory, {
        pending: tracker.pending,
        knownState: tracker.knownState,
        knownSince: tracker.knownSince,
        unstored: true,
      });
    }
  }
  #hasUnstoredProject(checkout: string): boolean {
    const projects = this.#projectsOf.get(checkout);
    if (projects) {
      for (const dir of projects) {
        if (this.#projectTrackers.get(dir)?.unstored) return true;
      }
      return false;
    }
    return !!this.#projectTrackers.get(checkout)?.unstored;
  }
  get(key: string): EntityState | undefined {
    return this.#states.get(key);
  }
  /** Query the same membership and placement that the entity rollups use. */
  affectedKeys(sessionIDs: readonly string[], taskID?: string): string[] {
    const candidates = new Set([entityKey("global", "global")]);
    const projects = new Set<string>();
    const metadata = (session: string) => this.family.getMetadata(session);
    for (const id of sessionIDs) {
      for (const ancestor of sessionAncestors(id, metadata)) {
        candidates.add(entityKey("session", ancestor));
      }
      const assignment = this.#assignments.get(id);
      if (assignment) candidates.add(entityKey("task", assignment.key));
      if (assignment?.ownerDirectory) projects.add(assignment.ownerDirectory);
      const discovered = this.#discoveredOf.get(id);
      if (discovered) candidates.add(entityKey("task", discovered));
      const checkout = this.#checkoutOf.get(id) ?? metadata(id)?.directory;
      if (!checkout) continue;
      candidates.add(entityKey("checkout", checkout));
      candidates.add(entityKey("task", taskEntityID("discovered", checkout)));
      const archive = this.#archiveOf.get(checkout);
      if (archive) candidates.add(entityKey("archive", archive));
      for (const project of this.#projectsOf.get(checkout) ?? []) {
        projects.add(project);
      }
    }
    for (const project of projects) {
      candidates.add(entityKey("project", project));
      const program = this.#programOf.get(project);
      if (program) candidates.add(entityKey("program", program));
    }
    return collectAffectedEntityKeys({
      sessions: sessionIDs,
      taskID,
      candidates,
      hasState: (key) => this.#states.has(key),
    });
  }
  /** The same public request identities the session lamp and dock consume. */
  releasedPermissions(id: string): readonly { id: string }[] {
    return this.get(entityKey("session", id))?.evidence?.requests
      ?.permissions ?? [];
  }
  /** Selected composer scope: borrow the own work and the assigned task roster.
   * No sibling enumeration or fanout to every session when a helper changes. */
  composerLink(id: string): ComposerLinkState {
    const session = this.get(entityKey("session", id));
    if (!session) return "none";
    const task = this.taskOf(id);
    const helpers = task
      ? this.get(entityKey("task", task))?.helpers
      : undefined;
    if (
      session.evidence?.nativeRun || session.evidence?.continuation ||
      session.shells?.state === "working" ||
      helpers?.counts.running
    ) {
      return "running";
    }
    return helpers?.ids.length ? "idle" : "none";
  }
  terminalOwners(
    inventory: Pick<TerminalTracking, "counts" | "runningIDs">,
  ): void {
    this.#terminalInventory = inventory;
  }
  /** The live keyed map, copied by snapshot assembly like the other maps. */
  values(): Map<string, EntityState> {
    return this.#states;
  }
  /** A new user generation starts without transitions from the previous one. */
  reset(): void {
    for (const lifetime of this.#permissions.values()) {
      this.clock.clear(lifetime.wake?.timer);
      lifetime.wake = undefined;
    }
    this.#states.clear();
    this.#own.clear();
    this.#restoredFinishes.clear();
    this.#unlistedCheckoutFinishes.clear();
    this.#projectTrackers.clear();
    this.#ancestorActivity.clear();
    this.#sessionWork.clear();
    this.#graced.clear();
    // ProjectSummaries retains structural placements across user generations.
    this.#listed.clear();
    this.#checkoutTallies.clear();
    this.#programProjects.clear();
    this.#programOf.clear();
    this.#listingRevision++;
    this.#forms.clear();
    this.#checkoutDependencies.clear();
    this.#leaves.clear();
    this.#projectsOf.clear();
    this.#placement.clear();
    this.#archiveOf.clear();
    this.#archiveLeaves.clear();
    this.#assignments.clear();
    this.#assignmentIdentities.clear();
    this.#assignmentBlocker.clear();
    this.#assignmentWaiters.clear();
    this.#runningHelpers.clear();
    this.#discoveredOf.clear();
    this.#discoveredRoots.clear();
    this.#members.clear();
    this.#taskJoinOrder = 0;
    this.#taskTallies.clear();
    this.#helperEvidence.clear();
    this.#taskRosters.clear();
    this.#global = tally();
    this.#operations.clear();
    this.#checkoutOperations.clear();
  }
  close(): void {
    for (const lifetime of this.#permissions.values()) {
      this.clock.clear(lifetime.wake?.timer);
    }
    this.#permissions.clear();
  }

  #permissionKeys(
    entry: IndexMetadata,
    selected: readonly string[],
    refresh: () => void,
  ): string[] {
    const previous = this.#permissions.get(entry.id);
    const wake = previous?.wake;
    if (entry.deleted) {
      this.clock.clear(wake?.timer);
      this.#permissions.delete(entry.id);
      return [];
    }
    const input = entry.activity?.permissions;
    if (!input?.fresh && !previous?.slot) {
      // Native source loss is not settlement. A fresh snapshot reconciles IDs.
      this.clock.clear(wake?.timer);
      if (previous) previous.wake = undefined;
      return [];
    }
    const now = this.clock.now();
    const eligible = new Set(input?.fresh ? selected : []);
    const due = input?.fresh
      ? new Map(
        [...eligible].map((id) => [
          id,
          previous?.due.get(id) ?? now + PERMISSION_GRACE_MS,
        ]),
      )
      : previous?.due ?? new Map<string, number>();
    const active: string[] = [];
    const through = previous?.through ?? -Infinity;
    let next = Infinity;
    // V1 can retire its fresh inventory between requests. That retires all
    // interactive evidence, but not the separate display reservation.
    for (const id of eligible) {
      const at = due.get(id);
      if (at === undefined) continue;
      if (at <= through) active.push(id);
      else next = Math.min(next, at);
    }
    // Only the deadline callback releases the grace. A summary refresh can
    // arrive after the deadline but before its callback; reading the clock
    // there would publish a lamp before Inbox reconciles persisted policy.
    const disposition = permissionSlot(
      previous?.slot,
      !!active.length,
      now,
      through,
      next,
    );
    next = disposition.wake;
    const retainWake = wake?.at === next;
    const lifetime = {
      due,
      through,
      wake: retainWake ? wake : undefined,
      refresh,
      slot: disposition.slot,
    };
    if (due.size || lifetime.slot) {
      this.#permissions.set(entry.id, lifetime);
    } else this.#permissions.delete(entry.id);
    if (!retainWake) {
      this.clock.clear(wake?.timer);
      if (Number.isFinite(next)) {
        const pending: PermissionWake = { at: next };
        lifetime.wake = pending;
        pending.timer = this.clock.set(() => {
          const current = this.#permissions.get(entry.id);
          if (current?.wake !== pending) return;
          current.wake = undefined;
          current.through = Math.max(pending.at, this.clock.now());
          current.refresh();
        }, Math.max(0, next - now));
      }
    }
    return active;
  }

  /** A received operation owned by a project directory (e.g. a creation
   * before its session exists) colours that checkout and its projects. */
  checkoutOperation(directory: string, value?: "working" | "blocked"): void {
    if (value) this.#checkoutOperations.set(directory, value);
    else this.#checkoutOperations.delete(directory);
    const upserts: EntityState[] = [];
    this.#checkout(directory, upserts);
    if (upserts.length) this.publish(upserts, []);
  }
  /** Record a session's received-operation input; the caller re-derives it. */
  operation(id: string, value?: "working" | "blocked"): void {
    if (value === "blocked") this.#operations.set(id, value);
    else this.#operations.delete(id);
  }
  /** Root record edits affect just those roots' trees. */
  membershipChanged(roots: Iterable<string>): void {
    const upserts: EntityState[] = [], removals: string[] = [];
    const dirty = new Set<string>(), projects = new Set<string>();
    const checkouts = new Set<string>();
    const seenRestored = new Set<string>();
    const reconcileRestored = (id: string) => {
      if (seenRestored.has(id) || this.#own.has(id)) return;
      const existing = this.#restoredFinishes.get(id);
      if (!existing) return;
      seenRestored.add(id);
      for (
        const changed of this.#applyRestoredFinish(id, existing.checkout, dirty)
      ) {
        checkouts.add(changed);
      }
    };
    for (const root of roots) {
      reconcileRestored(root);
      for (const id of this.family.descendants(root)) {
        if (this.#own.has(id)) {
          this.#reassign(
            id,
            this.#contribution(id),
            dirty,
            projects,
            checkouts,
            upserts,
          );
        } else {
          reconcileRestored(id);
        }
      }
    }
    for (const checkout of checkouts) this.#checkout(checkout, upserts);
    this.#refreshTasks(dirty, upserts, removals);
    this.#refreshProjects(projects, upserts);
    if (upserts.length || removals.length) this.publish(upserts, removals);
  }

  taskOf(id: string): string | undefined {
    return this.#assignments.get(id)?.key;
  }

  memberOf(id: string): string | undefined {
    return this.#checkoutOf.get(id);
  }

  listed(checkout: string): Iterable<string> {
    return this.#listed.get(checkout)?.keys() ?? [];
  }

  get listingRevision(): number {
    return this.#listingRevision;
  }
  /** S18: the checkout a session belongs to, as placed by ProjectSummaries. */
  member(id: string, checkout?: string): void {
    const before = this.#checkoutOf.get(id);
    if (before === checkout) return;
    const upserts: EntityState[] = [];
    const task = this.taskOf(id);
    const bucket = sessionCheckoutFinishBucket(
      this.#assignments.get(id),
      this.#discoveredOf.has(id),
    );
    const contribution = this.#contribution(id);
    if (before) {
      if (task) this.#list(before, task, -1);
      this.#addCheckoutContribution(before, contribution, bucket, -1);
    }
    if (checkout) {
      this.#checkoutOf.set(id, checkout);
      if (task) this.#list(checkout, task, 1);
      this.#addCheckoutContribution(checkout, contribution, bucket, 1);
    } else this.#checkoutOf.delete(id);
    if (before) this.#checkout(before, upserts);
    if (checkout) this.#checkout(checkout, upserts);
    if (upserts.length) this.publish(upserts, []);
  }
  /** S21: a checkout's state with its fresh location forms. */
  checkout(directory: string, forms: number, dependencies = 0): EntityState {
    if (forms) this.#forms.set(directory, forms);
    else this.#forms.delete(directory);
    if (dependencies) this.#checkoutDependencies.set(directory, dependencies);
    else this.#checkoutDependencies.delete(directory);
    const upserts: EntityState[] = [];
    this.#checkout(directory, upserts);
    if (upserts.length) this.publish(upserts, []);
    return this.#states.get(entityKey("checkout", directory))!;
  }
  /** A project's state over its checkouts (or itself when it has none). */
  project(directory: string, checkouts: readonly string[]): EntityState {
    const previous = this.#leaves.get(directory) ?? [];
    const next = [...new Set(checkouts.length ? checkouts : [directory])];
    for (const leaf of previous) {
      if (next.includes(leaf)) continue;
      this.#projectsOf.get(leaf)?.delete(directory);
    }
    this.#leaves.set(directory, next);
    for (const leaf of next) {
      if (previous.includes(leaf)) continue;
      const projects = this.#projectsOf.get(leaf) ?? new Set<string>();
      projects.add(directory);
      this.#projectsOf.set(leaf, projects);
    }
    const upserts: EntityState[] = [];
    this.#project(directory, upserts);
    if (upserts.length) this.publish(upserts, []);
    return this.#states.get(entityKey("project", directory))!;
  }
  /** The same checkout membership used by project rollups and view leases. */
  projectLeaves(
    directory: string,
    leaves: Iterable<string> = this.#leaves.get(directory) ?? [directory],
  ): readonly string[] {
    return contributingProjectLeaves(
      directory,
      leaves,
      (leaf) => this.#archiveOf.has(leaf),
    );
  }
  /** Reconcile only the membership supplied by ProjectPrograms, not sidebar rows. */
  programs(groups: ReadonlyMap<string, readonly string[]>): void {
    const previous = this.#programProjects;
    this.#programProjects = new Map(groups);
    const next = new Map<string, string>();
    for (const [id, projects] of groups) {
      for (const project of projects) next.set(project, id);
    }
    const dirty = new Set<string>();
    for (const [project, id] of this.#programOf) {
      if (next.get(project) !== id) dirty.add(id);
    }
    for (const [project, id] of next) {
      if (this.#programOf.get(project) !== id) dirty.add(id);
    }
    this.#programOf = next;
    const upserts: EntityState[] = [], removals: string[] = [];
    for (const id of previous.keys()) {
      if (groups.has(id)) continue;
      const key = entityKey("program", id);
      if (this.#states.delete(key)) removals.push(key);
    }
    for (const id of groups.keys()) {
      if (!previous.has(id) || dirty.has(id)) this.#program(id, upserts);
    }
    if (upserts.length || removals.length) this.publish(upserts, removals);
  }
  /** A directory is no longer summarized: its aggregates are gone. */
  placement(
    facts: Pick<
      ProjectSummary,
      "directory" | "archived" | "availability" | "topology"
    >,
  ): void {
    this.#placement.set(facts.directory, {
      directory: facts.directory,
      archived: facts.archived,
      availability: facts.availability,
      topology: facts.topology,
    });
    const upserts: EntityState[] = [];
    if (this.#placeArchive(facts.directory, upserts)) {
      const parents = [...this.#projectsOf.get(facts.directory) ?? []].filter(
        (project) => project !== facts.directory,
      );
      this.#refreshProjects(parents, upserts);
    }
    if (upserts.length) this.publish(upserts, []);
  }

  drop(directory: string): void {
    const upserts: EntityState[] = [];
    const removals: string[] = [];
    const memberProjects = [...this.#projectsOf.get(directory) ?? []].filter(
      (parent) => parent !== directory,
    );
    for (const parent of memberProjects) {
      const leaves = this.#leaves.get(parent);
      if (!leaves) continue;
      const remaining = leaves.filter((leaf) => leaf !== directory);
      this.#leaves.set(parent, remaining.length ? remaining : [parent]);
    }
    this.#projectsOf.delete(directory);
    for (const leaf of this.#leaves.get(directory) ?? []) {
      this.#projectsOf.get(leaf)?.delete(directory);
    }
    this.#leaves.delete(directory);
    for (const kind of ["checkout", "project"] as const) {
      const key = entityKey(kind, directory);
      if (this.#states.delete(key)) removals.push(key);
    }
    this.#forms.delete(directory);
    this.#checkoutDependencies.delete(directory);
    this.#placement.delete(directory);
    const archiveChanged = this.#placeArchive(directory, upserts);
    if (memberProjects.length && !archiveChanged) {
      this.#bumpListingRevision();
    }
    this.#refreshProjects(memberProjects, upserts);
    const program = this.#programOf.get(directory);
    if (program) this.#program(program, upserts);
    if (upserts.length || removals.length) this.publish(upserts, removals);
  }
  /** Interpret one session, publish its state and its ancestors' descendant
   * evidence. Returns the supervision verdict it was derived from. */
  session(
    entry: IndexMetadata,
    acknowledged: number,
    retainedTerminal = 0,
    observation?: {
      acknowledged: number;
      receive(verdict: ReturnType<SessionSupervision["session"]>): void;
    },
  ): ReturnType<SessionSupervision["session"]> {
    const native = this.supervision.inputs(
      entry,
      this.#terminalInventory?.runningIDs(entry.id),
    );
    const permissions = this.#permissionKeys(entry, native.permissions, () => {
      if (this.onPermissionDeadline) this.onPermissionDeadline(entry.id);
      else this.session(entry, acknowledged, retainedTerminal);
    });
    const inputs = { ...native, permissions };
    const operation = this.#operations.get(entry.id);
    const opened = this.openedByUser(entry.id);
    if (observation) {
      observation.receive(this.supervision.observeNative(
        entry,
        observation.acknowledged,
        inputs,
        operation,
        opened !== undefined,
      ));
    }
    const verdict = this.supervision.session(
      entry,
      acknowledged,
      retainedTerminal,
      inputs,
      operation,
      opened !== undefined,
    );
    const upserts: EntityState[] = [], removals: string[] = [];
    const tasks = new Set<string>(), projects = new Set<string>();
    const checkouts = new Set<string>();
    const clearedRestored = this.#restoredFinishes.has(entry.id)
      ? this.#applyRestoredFinish(entry.id, undefined, tasks)
      : [];
    for (const checkout of clearedRestored) checkouts.add(checkout);
    const contribution = this.#contribution(entry.id);
    const admitted = !this.#own.has(entry.id);
    let helperChanged = false;
    const counts = entry.deleted
      ? undefined
      : own(verdict.status, verdict.unseen === true);
    const start = inputs.items.find((item) => item.kind === "execution")
      ?.startedAt;
    const ancestors = this.#ancestorActivity.update(
      entry.id,
      entry.parentID,
      contribution.counts,
      counts,
      counts && inputs.work
        ? {
          id: entry.id,
          kind: "helper",
          label: "Helper",
          title: entry.title ?? entry.id,
          ...(start === undefined ? {} : { startedAt: start }),
          state: verdict.status,
        }
        : undefined,
      {
        activeWork: Number(inputs.work),
        pendingInputs: Number(
          inputs.nativePendingPermissions > 0 || inputs.questions > 0,
        ),
      },
    );
    if (!counts) {
      this.#retire(entry.id, removals);
    } else {
      const state = verdict.status;
      this.#own.set(entry.id, counts);
      const value = this.#session(
        entry,
        verdict,
        state,
        counts,
        inputs,
        opened,
      );
      if (value.cause === "permission") {
        this.#graced.set(
          entry.id,
          (value.evidence?.requests?.permissions ?? []).map((r) => r.id)
            .sort(),
        );
      } else this.#graced.delete(entry.id);
      if (this.#setSession(value)) upserts.push(value);
      helperChanged = this.#recordTaskHelper(value, entry.timeCreated);
    }
    for (const id of ancestors) if (id !== entry.id) this.#refresh(id, upserts);
    this.#sessionAssignment(
      entry,
      admitted,
      contribution,
      tasks,
      projects,
      checkouts,
      upserts,
    );
    const discovered = this.#discoveredOf.get(entry.id);
    if (discovered && this.#discoveredRoots.get(discovered)?.has(entry.id)) {
      this.#updateDiscoveredRoot(discovered, entry.id, tasks);
    }
    const task = this.taskOf(entry.id);
    if (helperChanged && task) {
      this.#updateTaskHelper(
        task,
        entry.id,
        this.#members.get(task)?.get(entry.id),
        tasks,
      );
    }
    this.#contribute(
      entry.id,
      contribution,
      tasks,
      projects,
      checkouts,
      upserts,
    );
    for (const checkout of checkouts) {
      this.#checkout(checkout, upserts);
    }
    this.#refreshTasks(tasks, upserts, removals);
    this.#refreshProjects(projects, upserts);
    if (upserts.length || removals.length) this.publish(upserts, removals);
    return verdict;
  }
  /** A session left the index: its state is none and its entity is gone. */
  remove(id: string): void {
    const upserts: EntityState[] = [], removals: string[] = [];
    const contribution = this.#contribution(id);
    const ancestors = this.#ancestorActivity.update(
      id,
      undefined,
      contribution.counts,
      undefined,
    );
    this.#retire(id, removals);
    for (const ancestor of ancestors) this.#refresh(ancestor, upserts);
    const tasks = new Set<string>(), projects = new Set<string>();
    const checkouts = new Set<string>();
    const clearedRestored = this.#restoredFinishes.has(id)
      ? this.#applyRestoredFinish(id, undefined, tasks)
      : [];
    for (const checkout of clearedRestored) checkouts.add(checkout);
    const proved = this.#assignmentIdentities.delete(id);
    this.#reassign(id, contribution, tasks, projects, checkouts, upserts);
    if (proved) {
      this.#reassignDescendants(id, tasks, projects, checkouts, upserts);
    }
    this.#contribute(id, contribution, tasks, projects, checkouts, upserts);
    for (const checkout of checkouts) {
      this.#checkout(checkout, upserts);
    }
    this.#checkoutOf.delete(id);
    this.#refreshTasks(tasks, upserts, removals);
    this.#refreshProjects(projects, upserts);
    if (upserts.length || removals.length) this.publish(upserts, removals);
  }
  #contribution(id: string): Contribution {
    const counts = this.#own.get(id);
    const session = this.#states.get(entityKey("session", id));
    return {
      counts: counts ? { ...counts } : own("none", false),
      dependencies: session?.dependencies ?? 0,
      graced: this.#graced.has(id) ? 1 : 0,
      requests: this.#graced.get(id) ?? [],
      runStartedAt: session?.runStartedAt,
      finishedAt: counts?.finished ? session?.terminal : undefined,
    };
  }
  #discoveredScope(root: string): string | undefined {
    const directory = this.rootDirectory(root);
    return directory ? taskEntityID("discovered", directory) : undefined;
  }
  #assignmentIdentity(id: string): AssignmentIdentity | undefined {
    return this.family.hierarchy
      ? this.family.hierarchy.identity(id)
      : this.family.getMetadata(id);
  }

  #sessionAssignment(
    entry: IndexMetadata,
    admitted: boolean,
    contribution: Contribution,
    tasks: Set<string>,
    projects: Set<string>,
    checkouts: Set<string>,
    upserts: EntityState[],
  ): void {
    const { id } = entry;
    const previous = this.#assignmentIdentities.get(id);
    const current = this.family.hierarchy?.identity(id) ?? entry;
    const reparented = previous && previous.parentID !== current.parentID;
    const task = this.taskOf(id);
    const scoped = previous && !current.parentID &&
      !task?.startsWith("task/") &&
      (previous.directory !== current.directory ||
        previous.taskCreateMarker !== current.taskCreateMarker ||
        task === taskEntityID("session", id) &&
          this.#discoveredOf.get(id) !== this.#discoveredScope(id));
    const blocker = this.#assignmentBlocker.get(id);
    // A keyed identity read can supply proof before its own index publication.
    const resolved = blocker && this.#assignmentIdentity(blocker)
      ? blocker
      : undefined;
    this.#rememberAssignmentIdentity(id, current);
    if (entry.deleted ? !!task : admitted || reparented || scoped || resolved) {
      this.#reassign(id, contribution, tasks, projects, checkouts, upserts);
    }
    if (reparented || scoped) {
      this.#reassignDescendants(id, tasks, projects, checkouts, upserts);
    }
    // Catalog activity can arrive after hierarchy proof. Only members that
    // actually recorded this missing identity need reconsidering on arrival.
    this.#resolveAssignmentWaiters(id, tasks, projects, checkouts, upserts);
    if (resolved) {
      this.#resolveAssignmentWaiters(
        resolved,
        tasks,
        projects,
        checkouts,
        upserts,
      );
    }
  }

  #resolveAssignmentWaiters(
    id: string,
    tasks: Set<string>,
    projects: Set<string>,
    checkouts: Set<string>,
    upserts: EntityState[],
  ): void {
    const waiters = this.#assignmentWaiters.get(id);
    if (!waiters) return;
    for (const member of waiters) {
      this.#reassign(
        member,
        this.#contribution(member),
        tasks,
        projects,
        checkouts,
        upserts,
      );
    }
  }

  #reassignDescendants(
    id: string,
    tasks: Set<string>,
    projects: Set<string>,
    checkouts: Set<string>,
    upserts: EntityState[],
  ): void {
    for (const member of this.family.descendants(id)) {
      if (member !== id && this.#own.has(member)) {
        this.#reassign(
          member,
          this.#contribution(member),
          tasks,
          projects,
          checkouts,
          upserts,
        );
      }
    }
  }

  #reassign(
    id: string,
    contribution: Contribution,
    tasks: Set<string>,
    projects: Set<string>,
    checkouts: Set<string>,
    upserts: EntityState[],
  ): void {
    this.#assign(id, contribution, tasks, projects, checkouts, upserts);
    const missing = this.#own.has(id) ? this.#missingAncestor(id) : undefined;
    const before = this.#assignmentBlocker.get(id);
    const blocker = this.taskOf(id) === `pending/${id}` ? missing : undefined;
    if (before !== blocker) {
      if (before) {
        const waiters = this.#assignmentWaiters.get(before)!;
        waiters.delete(id);
        if (!waiters.size) this.#assignmentWaiters.delete(before);
      }
      if (blocker) {
        const waiters = this.#assignmentWaiters.get(blocker) ??
          new Set<string>();
        waiters.add(id);
        this.#assignmentWaiters.set(blocker, waiters);
        this.#assignmentBlocker.set(id, blocker);
      } else this.#assignmentBlocker.delete(id);
    }
  }

  #missingAncestor(id: string): string | undefined {
    const visited = new Set([id]);
    const identity = this.family.hierarchy?.identity(id) ??
      this.#assignmentIdentities.get(id);
    let ancestor = identity?.parentID;
    while (ancestor && !visited.has(ancestor)) {
      const parent = this.#assignmentIdentity(ancestor);
      if (!parent) return ancestor;
      if (!this.#assignmentIdentities.has(ancestor)) {
        this.#rememberAssignmentIdentity(ancestor, parent);
      }
      visited.add(ancestor);
      ancestor = parent.parentID;
    }
    return undefined;
  }

  #rememberAssignmentIdentity(id: string, identity: AssignmentIdentity): void {
    const { directory, parentID, taskCreateMarker } = identity;
    this.#assignmentIdentities.set(id, {
      directory,
      parentID,
      taskCreateMarker,
    });
  }
  /** Move the existing contribution before applying any change in its value. */
  #assign(
    id: string,
    contribution: Contribution,
    tasks: Set<string>,
    projects: Set<string>,
    checkouts: Set<string>,
    upserts: EntityState[],
  ): void {
    const member = this.#own.has(id) ? this.membership(id) : undefined;
    const root = member?.kind === "unassigned" ? member.rootID : undefined;
    const previous = this.#assignments.get(id);
    const before = previous?.key;
    const wasClosed = !!previous?.closed;
    const ownerDirectory = member?.kind === "assigned"
      ? member.taskDirectory
      : undefined;
    const closed = member?.kind === "assigned"
      ? this.taskClosed(member.taskID)
      : false;
    const next = member?.kind === "assigned"
      ? taskEntityID("task", member.taskID)
      : root
      ? taskEntityID("session", root)
      : this.#own.has(id)
      ? `pending/${id}`
      : undefined;
    // Keep family supervision independent of the project-wide navigation lamp.
    // Both consume this one membership verdict and the same own contribution.
    const checkout = this.#checkoutOf.get(id);
    const hadOpenTasks = checkout
      ? this.#checkoutHasOpenTasks(checkout)
      : false;
    const discovered = root ? this.#discoveredScope(root) : undefined;
    const oldDiscovered = this.#discoveredOf.get(id);
    const beforeBucket = sessionCheckoutFinishBucket(previous, !!oldDiscovered);
    const nextAssignment = next
      ? {
        key: next,
        ownerDirectory,
        ...(closed ? { closed: true } : {}),
      }
      : undefined;
    const afterBucket = sessionCheckoutFinishBucket(
      nextAssignment,
      !!discovered,
    );
    if (oldDiscovered !== discovered) {
      if (oldDiscovered) {
        this.#adjustMembership(oldDiscovered, id, contribution, -1, tasks);
        if (before === taskEntityID("session", id)) {
          this.#removeDiscoveredRoot(oldDiscovered, id);
        }
      }
      if (discovered) {
        this.#discoveredOf.set(id, discovered);
        this.#adjustMembership(discovered, id, contribution, 1, tasks);
      } else this.#discoveredOf.delete(id);
    }
    if (discovered && root === id) {
      this.#updateDiscoveredRoot(discovered, id, tasks);
    }
    if (previous?.ownerDirectory !== ownerDirectory) {
      this.#trackRunningHelper(
        id,
        previous?.ownerDirectory,
        ownerDirectory,
        projects,
      );
    }
    if (
      nextAssignment &&
      (before !== next || previous?.ownerDirectory !== ownerDirectory ||
        wasClosed !== closed)
    ) {
      this.#assignments.set(id, nextAssignment);
    } else if (!nextAssignment) this.#assignments.delete(id);
    if (before !== next) {
      if (oldDiscovered && oldDiscovered === discovered) {
        if (before === taskEntityID("session", id)) {
          this.#removeDiscoveredRoot(discovered, id);
        }
        tasks.add(discovered);
      }
      if (before) {
        this.#adjustMembership(before, id, contribution, -1, tasks);
        if (checkout) this.#list(checkout, before, -1);
      }
      if (next) {
        this.#adjustMembership(next, id, contribution, 1, tasks);
        if (checkout) this.#list(checkout, next, 1);
      }
    }
    const hasOpenTasks = checkout
      ? this.#checkoutHasOpenTasks(checkout)
      : false;
    if (beforeBucket !== afterBucket) {
      if (checkout) {
        this.#addCheckoutContribution(checkout, contribution, beforeBucket, -1);
        this.#addCheckoutContribution(checkout, contribution, afterBucket, 1);
      }
      const beforeGlobal = checkoutContribution(
        contribution,
        beforeBucket === "suppressed",
      );
      const afterGlobal = checkoutContribution(
        contribution,
        afterBucket === "suppressed",
      );
      if (JSON.stringify(beforeGlobal) !== JSON.stringify(afterGlobal)) {
        add(this.#global, beforeGlobal, -1);
        add(this.#global, afterGlobal, 1);
        const value = this.#aggregate("global", "global", this.#global, 0);
        if (this.#set(value)) upserts.push(value);
      }
    }
    if (
      checkout &&
      (beforeBucket !== afterBucket || hadOpenTasks !== hasOpenTasks)
    ) {
      checkouts.add(checkout);
    }
  }

  #adjustMembership(
    group: string,
    id: string,
    value: Contribution,
    sign: 1 | -1,
    dirty: Set<string>,
  ): void {
    const members = this.#members.get(group) ?? new Map<string, number>();
    const joined = sign > 0
      ? members.get(id) ?? ++this.#taskJoinOrder
      : undefined;
    if (joined !== undefined) members.set(id, joined);
    else members.delete(id);
    this.#members.set(group, members);
    if (!group.startsWith("discovered/")) {
      this.#updateTaskHelper(group, id, joined, dirty);
    }
    this.#delta(group, value, sign, dirty);
  }

  #recordTaskHelper(value: EntityState, timeCreated: number): boolean {
    const before = this.#helperEvidence.get(value.id);
    const after = taskHelperEvidence(before, value, timeCreated);
    if (before === after) return false;
    if (after) this.#helperEvidence.set(value.id, after);
    else this.#helperEvidence.delete(value.id);
    return true;
  }

  #updateTaskHelper(
    task: string,
    id: string,
    joined: number | undefined,
    dirty: Set<string>,
  ): void {
    const evidence = joined === undefined
      ? undefined
      : this.#helperEvidence.get(id);
    let roster = this.#taskRosters.get(task);
    if (!roster && evidence) {
      roster = new TaskHelperRoster(emptyTaskHelpers, helperResult);
      this.#taskRosters.set(task, roster);
    }
    if (roster?.update(id, evidence, joined)) dirty.add(task);
  }

  #removeDiscoveredRoot(group: string, id: string): void {
    const roots = this.#discoveredRoots.get(group);
    roots?.delete(id);
    if (!roots?.size) this.#discoveredRoots.delete(group);
  }

  #updateDiscoveredRoot(group: string, id: string, dirty: Set<string>): void {
    const entry = this.family.getMetadata(id);
    if (!entry || entry.deleted) return;
    const roots = this.#discoveredRoots.get(group) ?? new Map();
    const old = roots.get(id);
    if (
      old?.title === entry.title && old.directory === entry.directory &&
      old.timeCreated === entry.timeCreated &&
      old.timeUpdated === entry.timeUpdated
    ) return;
    roots.set(id, discoveredRoot(entry));
    this.#discoveredRoots.set(group, roots);
    dirty.add(group);
  }

  #delta(
    task: string,
    value: Contribution,
    sign: 1 | -1,
    tasks: Set<string>,
  ): void {
    const sum = this.#taskTallies.get(task) ?? tally();
    this.#taskTallies.set(task, sum);
    add(sum, value, sign);
    tasks.add(task);
  }

  #packet?: {
    tasks: Set<string>;
    projects: Set<string>;
    archives: Set<string>;
    listingChanged: boolean;
  };

  #bumpListingRevision(): void {
    this.#listingRevision++;
    if (this.#packet) this.#packet.listingChanged = true;
    else this.onListingChanged?.();
  }

  /** Derive task rosters, foreign helper rollups and archives once per publication packet. */
  publicationPacket(apply: () => void): void {
    if (this.#packet) {
      apply();
      return;
    }
    const packet = this.#packet = {
      tasks: new Set<string>(),
      projects: new Set<string>(),
      archives: new Set<string>(),
      listingChanged: false,
    };
    try {
      apply();
    } finally {
      this.#packet = undefined;
      const upserts: EntityState[] = [], removals: string[] = [];
      this.#refreshTasks(packet.tasks, upserts, removals);
      this.#refreshProjects(packet.projects, upserts);
      this.#refreshArchives(packet.archives, upserts);
      if (upserts.length || removals.length) this.publish(upserts, removals);
      if (packet.listingChanged) this.onListingChanged?.();
    }
  }

  #refreshTasks(
    tasks: Set<string>,
    upserts: EntityState[],
    removals: string[],
  ): void {
    if (this.#packet) {
      for (const id of tasks) this.#packet.tasks.add(id);
      return;
    }
    for (const id of tasks) {
      const discovered = id.startsWith("discovered/");
      const key = entityKey("task", id);
      if (!this.#members.get(id)?.size) {
        this.#members.delete(id);
        if (this.#states.delete(key)) {
          removals.push(key);
          if (discovered) this.#bumpListingRevision();
        }
        this.#taskTallies.delete(id);
        this.#taskRosters.delete(id);
      } else {
        const value = this.#aggregate(
          "task",
          id,
          this.#taskTallies.get(id)!,
          0,
        );
        if (discovered) {
          const roster = [...this.#discoveredRoots.get(id)?.values() ?? []];
          value.discovered = {
            roots: roster.length,
            members: this.#members.get(id)!.size,
            roster,
          };
          if (!this.#states.has(key)) this.#bumpListingRevision();
        } else {
          value.helpers = this.#taskRosters.get(id)?.result() ??
            emptyTaskHelpers;
          if (value.helpers === emptyTaskHelpers) this.#taskRosters.delete(id);
        }
        if (this.#set(value)) upserts.push(value);
      }
    }
  }

  /** Fan out the single session verdict along independent ancestry and location axes. */
  #contribute(
    id: string,
    before: Contribution,
    tasks: Set<string>,
    projects: Set<string>,
    checkouts: Set<string>,
    upserts: EntityState[],
  ): void {
    const after = this.#contribution(id);
    const assignment = this.#assignments.get(id);
    if (assignment?.ownerDirectory) {
      this.#trackRunningHelper(
        id,
        assignment.ownerDirectory,
        assignment.ownerDirectory,
        projects,
        before.runStartedAt !== after.runStartedAt,
      );
    }
    const checkout = this.#checkoutOf.get(id);
    if (JSON.stringify(before) === JSON.stringify(after)) {
      if (checkout && this.#hasUnstoredProject(checkout)) {
        checkouts.add(checkout);
      }
      return;
    }
    for (const task of [assignment?.key, this.#discoveredOf.get(id)]) {
      if (!task) continue;
      this.#delta(task, before, -1, tasks);
      this.#delta(task, after, 1, tasks);
    }
    const bucket = sessionCheckoutFinishBucket(
      assignment,
      this.#discoveredOf.has(id),
    );
    if (checkout) {
      this.#addCheckoutContribution(checkout, before, bucket, -1);
      this.#addCheckoutContribution(checkout, after, bucket, 1);
      checkouts.add(checkout);
    }
    const beforeGlobal = checkoutContribution(before, bucket === "suppressed");
    const afterGlobal = checkoutContribution(after, bucket === "suppressed");
    add(this.#global, beforeGlobal, -1);
    add(this.#global, afterGlobal, 1);
    const value = this.#aggregate("global", "global", this.#global, 0);
    if (this.#set(value)) upserts.push(value);
  }
  /** Place durable unseen activity without constructing or admitting a row. */
  restoredFinish(
    id: string,
    checkout?: string,
    finishedAt?: number,
  ): readonly string[] {
    const tasks = new Set<string>();
    const changed = this.#applyRestoredFinish(id, checkout, tasks, finishedAt);
    if (tasks.size) {
      const upserts: EntityState[] = [], removals: string[] = [];
      this.#refreshTasks(tasks, upserts, removals);
      if (upserts.length || removals.length) this.publish(upserts, removals);
    }
    return changed;
  }

  /** Session IDs currently holding a pre-hydration restored finish in matching checkouts. */
  restoredFinishesMatching(matches: (checkout: string) => boolean): string[] {
    const ids: string[] = [];
    for (const [id, value] of this.#restoredFinishes) {
      if (matches(value.checkout)) ids.push(id);
    }
    return ids;
  }

  #applyRestoredFinish(
    id: string,
    checkout: string | undefined,
    tasks: Set<string>,
    finishedAt?: number,
  ): readonly string[] {
    let bucket: "direct" | "unlisted" = "unlisted";
    let task: string | undefined;
    if (checkout !== undefined) {
      if (this.#own.has(id)) return [];
      const member = this.membership(id);
      if (member?.kind === "assigned") {
        if (this.taskClosed(member.taskID)) checkout = undefined;
        else {
          bucket = "direct";
          task = taskEntityID("task", member.taskID);
        }
      } else if (this.#checkoutHasOpenTasks(checkout)) {
        checkout = undefined;
      }
    }
    const previous = this.#restoredFinishes.get(id);
    const nextFinishedAt = checkout !== undefined
      ? finishedAt ?? previous?.finishedAt
      : undefined;
    if (
      previous?.checkout === checkout &&
      (checkout === undefined ||
        (previous?.bucket === bucket && previous?.task === task &&
          previous?.finishedAt === nextFinishedAt))
    ) {
      return [];
    }
    if (previous !== undefined) {
      const prevContribution: Contribution = {
        counts: own("finished", true),
        dependencies: 0,
        graced: 0,
        requests: [],
        finishedAt: previous.finishedAt,
      };
      this.#addCheckoutContribution(
        previous.checkout,
        prevContribution,
        previous.bucket,
        -1,
      );
      if (previous.task) {
        this.#adjustMembership(previous.task, id, prevContribution, -1, tasks);
        this.#list(previous.checkout, previous.task, -1);
      }
    }
    if (checkout !== undefined) {
      const nextContribution: Contribution = {
        counts: own("finished", true),
        dependencies: 0,
        graced: 0,
        requests: [],
        finishedAt: nextFinishedAt,
      };
      this.#restoredFinishes.set(id, {
        checkout,
        bucket,
        ...(task ? { task } : {}),
        ...(nextFinishedAt === undefined ? {} : { finishedAt: nextFinishedAt }),
      });
      this.#addCheckoutContribution(checkout, nextContribution, bucket, 1);
      if (task) {
        this.#adjustMembership(task, id, nextContribution, 1, tasks);
        this.#list(checkout, task, 1);
      }
    } else this.#restoredFinishes.delete(id);
    return [previous?.checkout, checkout].filter((leaf) => leaf !== undefined);
  }

  #checkoutHasOpenTasks(checkout: string): boolean {
    if (this.hasOpenTasks(checkout)) return true;
    const listed = this.#listed.get(checkout);
    if (!listed) return false;
    for (const task of listed.keys()) {
      if (
        task.startsWith("task/") &&
        !this.taskClosed(task.slice("task/".length))
      ) {
        return true;
      }
    }
    return false;
  }

  #addUnlistedFinish(
    checkout: string,
    finished: number,
    unseen: number,
    finishedAt: number | undefined,
    sign: 1 | -1,
  ): void {
    if (!finished && !unseen) return;
    const current = this.#unlistedCheckoutFinishes.get(checkout) ??
      { finished: 0, unseen: 0, finishTimes: new Map<number, number>() };
    current.finished += sign * finished;
    current.unseen += sign * unseen;
    if (finishedAt !== undefined && finished > 0) {
      const next = (current.finishTimes.get(finishedAt) ?? 0) + sign;
      if (next) current.finishTimes.set(finishedAt, next);
      else current.finishTimes.delete(finishedAt);
    }
    if (current.finished || current.unseen) {
      this.#unlistedCheckoutFinishes.set(checkout, current);
    } else this.#unlistedCheckoutFinishes.delete(checkout);
  }

  #addCheckoutContribution(
    checkout: string,
    value: Contribution,
    bucket: CheckoutFinishBucket,
    sign: 1 | -1,
  ): void {
    this.#addCheckout(
      checkout,
      checkoutContribution(value, bucket !== "direct"),
      sign,
    );
    if (bucket === "unlisted") {
      this.#addUnlistedFinish(
        checkout,
        value.counts.finished,
        value.counts.unseen,
        value.finishedAt,
        sign,
      );
    }
  }

  #effectiveCheckoutTally(
    checkout: string,
    suppressUnlisted = this.#checkoutHasOpenTasks(checkout),
  ): Tally {
    const base = this.#checkoutTallies.get(checkout);
    const unlisted = suppressUnlisted
      ? undefined
      : this.#unlistedCheckoutFinishes.get(checkout);
    if (!unlisted) return base ?? tally();
    const combined = tally();
    if (base) add(combined, base, 1);
    combined.counts.finished += unlisted.finished;
    combined.counts.unseen += unlisted.unseen;
    for (const [at, count] of unlisted.finishTimes) {
      const next = (combined.finishTimes.get(at) ?? 0) + count;
      if (next) combined.finishTimes.set(at, next);
    }
    return combined;
  }

  #addCheckout(checkout: string, value: Contribution, sign: 1 | -1): void {
    const total = this.#checkoutTallies.get(checkout) ?? tally();
    add(total, value, sign);
    if (
      total.counts.blocked || total.counts.working || total.counts.finished ||
      total.counts.unseen || total.dependencies || total.runStarts.size ||
      total.finishTimes.size
    ) this.#checkoutTallies.set(checkout, total);
    else this.#checkoutTallies.delete(checkout);
  }

  #list(checkout: string, task: string, sign: 1 | -1): void {
    const tasks = this.#listed.get(checkout) ?? new Map<string, number>();
    const before = tasks.get(task) ?? 0, count = before + sign;
    if (count) tasks.set(task, count);
    else tasks.delete(task);
    if (tasks.size) this.#listed.set(checkout, tasks);
    else this.#listed.delete(checkout);
    if (!!before !== !!count) this.#bumpListingRevision();
  }
  #checkout(directory: string, upserts: EntityState[]): void {
    const value = this.#aggregate(
      "checkout",
      directory,
      this.#effectiveCheckoutTally(directory),
      this.#forms.get(directory) ?? 0,
      this.#checkoutOperations.get(directory),
      this.#checkoutDependencies.get(directory) ?? 0,
    );
    if (this.#set(value)) upserts.push(value);
    this.#placeArchive(directory, upserts);
    for (const project of this.#projectsOf.get(directory) ?? []) {
      this.#project(project, upserts);
    }
  }
  #locations(leaves: Iterable<string>) {
    const members = tally();
    let forms = 0;
    let dependencies = 0;
    const operations: ("working" | "blocked")[] = [];
    const leafList = [...leaves];
    const suppressUnlisted = leafList.some((leaf) =>
      this.#checkoutHasOpenTasks(leaf)
    );
    for (const leaf of leafList) {
      if (
        this.#checkoutTallies.has(leaf) ||
        (!suppressUnlisted && this.#unlistedCheckoutFinishes.has(leaf))
      ) {
        add(members, this.#effectiveCheckoutTally(leaf, suppressUnlisted), 1);
      }
      forms += this.#forms.get(leaf) ?? 0;
      dependencies += this.#checkoutDependencies.get(leaf) ?? 0;
      const operation = this.#checkoutOperations.get(leaf);
      if (operation) operations.push(operation);
    }
    const state = rollupStatus(...operations);
    const operation = state === "blocked" || state === "working"
      ? state
      : undefined;
    return { members, forms, operation, dependencies };
  }
  #trackRunningHelper(
    id: string,
    before: string | undefined,
    owner: string | undefined,
    projects: Set<string>,
    clockChanged = false,
  ): void {
    // Use the same disposition as the task's running-helper roster.
    const active =
      this.get(entityKey("session", id))?.evidence?.helper === "running"
        ? owner
        : undefined;
    if (before && before !== active) {
      const helpers = this.#runningHelpers.get(before);
      if (helpers?.delete(id)) {
        if (!helpers.size) this.#runningHelpers.delete(before);
        projects.add(before);
      }
    }
    if (!active) return;
    const helpers = this.#runningHelpers.get(active) ?? new Set<string>();
    if (!helpers.has(id) || clockChanged) {
      helpers.add(id);
      this.#runningHelpers.set(active, helpers);
      projects.add(active);
    }
  }
  #refreshProjects(projects: Iterable<string>, upserts: EntityState[]): void {
    for (const directory of projects) {
      if (this.#packet) this.#packet.projects.add(directory);
      else if (this.#leaves.has(directory)) this.#project(directory, upserts);
    }
  }
  #addForeignHelperWork(
    directory: string,
    leaves: readonly string[],
    members: Tally,
  ): void {
    for (const id of this.#runningHelpers.get(directory) ?? []) {
      const checkout = this.#checkoutOf.get(id);
      if (checkout && leaves.includes(checkout)) continue;
      const work = this.#contribution(id);
      // Only current work crosses the ownership boundary, never unseen or PTYs.
      add(members, {
        counts: { ...own("none", false), working: work.counts.working },
        dependencies: 0,
        graced: 0,
        requests: [],
        runStartedAt: work.runStartedAt,
      }, 1);
    }
  }
  #hasPendingPermissionGrace(leaves: readonly string[]): boolean {
    for (const [id, lifetime] of this.#permissions) {
      if (!lifetime.wake) continue;
      const checkout = this.#checkoutOf.get(id);
      if (!checkout || !leaves.includes(checkout)) continue;
      for (const at of lifetime.due.values()) {
        if (at > lifetime.through) return true;
      }
    }
    return false;
  }
  #project(directory: string, upserts: EntityState[]): void {
    const leaves = this.projectLeaves(directory);
    const { members, forms, operation, dependencies } = this.#locations(leaves);
    this.#addForeignHelperWork(directory, leaves, members);
    const value = this.#aggregate(
      "project",
      directory,
      members,
      forms,
      operation,
      dependencies,
    );
    let latestFinish = -Infinity;
    for (const at of members.finishTimes.keys()) {
      latestFinish = Math.max(latestFinish, at);
    }
    const facts = this.projectStateOptions?.facts?.(directory, leaves);
    const decision = decideProjectStateSince({
      state: value.state,
      tracker: this.#projectTrackers.get(directory),
      events: {
        runStartedAt: value.runStartedAt,
        latestFinish: Number.isFinite(latestFinish) ? latestFinish : undefined,
        knownFinish: facts?.knownFinish,
        lastActivity: facts?.lastActivity,
      },
      stale: !!facts?.stale,
      settling: !!facts?.settling || this.#hasPendingPermissionGrace(leaves),
      now: this.clock.wallNow?.() ?? Date.now(),
    });
    this.#projectTrackers.set(directory, decision.tracker);
    if (decision.persist) {
      this.projectStateOptions?.persist?.(
        directory,
        decision.persist.state,
        decision.persist.since,
      );
    }
    if (decision.stateSince !== undefined) {
      value.stateSince = decision.stateSince;
    }
    if (this.#set(value)) upserts.push(value);
    const program = this.#programOf.get(directory);
    if (program) this.#program(program, upserts);
  }
  #program(id: string, upserts: EntityState[]): void {
    const leaves = new Set(
      this.#programProjects.get(id)!.flatMap((directory) =>
        this.projectLeaves(directory)
      ),
    );
    const { members, forms, operation, dependencies } = this.#locations(leaves);
    const value = this.#aggregate(
      "program",
      id,
      members,
      forms,
      operation,
      dependencies,
    );
    if (this.#set(value)) upserts.push(value);
  }
  /** C3 placement is shared unchanged with the client. A checkout state change
   * revisits only its old/new archive, never the session population. */
  #placeArchive(directory: string, upserts: EntityState[]): boolean {
    const facts = this.#placement.get(directory),
      before = this.#archiveOf.get(directory);
    const state = this.#states.get(entityKey("checkout", directory));
    const next = facts &&
        isCheckoutArchived({
          lifecycle: facts,
          status: state?.state ?? "none",
          dependencies: state?.dependencies,
          liveWork: state?.liveWork,
        })
      ? archiveEntityID(facts)
      : undefined;
    const changed = before !== next;
    if (changed) this.#bumpListingRevision();
    if (before && before !== next) {
      const leaves = this.#archiveLeaves.get(before);
      leaves?.delete(directory);
      if (!leaves?.size) this.#archiveLeaves.delete(before);
      this.#archiveOf.delete(directory);
    }
    if (next && next !== before) {
      const leaves = this.#archiveLeaves.get(next) ?? new Set<string>();
      leaves.add(directory);
      this.#archiveLeaves.set(next, leaves);
      this.#archiveOf.set(directory, next);
    }
    if (this.#packet) {
      if (before) this.#packet.archives.add(before);
      if (next) this.#packet.archives.add(next);
      return changed;
    }
    const affected = new Set<string>();
    if (before) affected.add(before);
    if (next) affected.add(next);
    this.#refreshArchives(affected, upserts);
    return changed;
  }
  #refreshArchives(archives: Iterable<string>, upserts: EntityState[]): void {
    for (const id of archives) {
      if (!id) continue;
      const { members, forms, dependencies } = this.#locations(
        this.#archiveLeaves.get(id) ?? [],
      );
      const value = this.#aggregate(
        "archive",
        id,
        members,
        forms,
        undefined,
        dependencies,
      );
      if (this.#set(value)) upserts.push(value);
    }
  }
  /** D78: members and local evidence feed the same aggregate lamp order. */
  #aggregate(
    kind: EntityState["kind"],
    id: string,
    members: Tally,
    forms: number,
    operation?: "working" | "blocked",
    dependencies = members.dependencies,
  ): EntityState {
    const { counts } = members;
    const { state, cause, liveWork } = aggregateTransition({
      counts,
      forms,
      dependencies,
      operation,
      graced: members.graced,
    });
    const before = this.#states.get(entityKey(kind, id));
    let runStartedAt = Infinity;
    for (const at of members.runStarts.keys()) {
      runStartedAt = Math.min(runStartedAt, at);
    }
    return {
      kind,
      id,
      state,
      ...(cause ? { cause } : {}),
      previous: !before
        ? "none"
        : before.state !== state
        ? before.state
        : before.previous,
      counts: { ...counts },
      ...(dependencies ? { dependencies } : {}),
      ...(liveWork ? { liveWork: true } : {}),
      ...(Number.isFinite(runStartedAt) ? { runStartedAt } : {}),
      ...(cause === "permission"
        ? {
          requests: [...members.requests.keys()].sort().map((id) => ({ id })),
        }
        : {}),
    };
  }
  #retire(id: string, removals: string[]): void {
    this.clock.clear(this.#permissions.get(id)?.wake?.timer);
    this.#permissions.delete(id);
    this.#own.delete(id);
    this.#sessionWork.delete(id);
    this.#graced.delete(id);
    this.#helperEvidence.delete(id);
    const key = entityKey("session", id);
    if (this.#states.delete(key)) removals.push(key);
  }
  /** Undefined means the task is unknown; an empty roster is a valid no-op. */
  finishedHelpers(task: string): string[] | undefined {
    const value = this.get(entityKey("task", task));
    return value &&
      (value.helpers?.ids ?? []).filter((id) => {
        const disposition = this.get(entityKey("session", id))?.evidence
          ?.helper;
        return disposition === "finished";
      });
  }
  /** The full family, not the checkout's view of it (D70). */
  subtree(id: string): string[] {
    return [...new Set([id, ...this.family.descendants(id)])].filter((id) =>
      !this.family.getMetadata(id)?.deleted
    );
  }
  #refresh(id: string, upserts: EntityState[]): void {
    const current = this.#states.get(entityKey("session", id));
    if (!current?.evidence) return;
    const descendants = this.#ancestorActivity.counts(id);
    const liveWork = this.#work(id);
    if (
      equalCounts(descendants, current.evidence.descendants) &&
      descendants.activeWork === current.evidence.descendants.activeWork &&
      descendants.pendingInputs ===
        current.evidence.descendants.pendingInputs &&
      liveWork === (current.evidence.liveWork ?? emptyLiveWork)
    ) return;
    const { liveWork: _previousWork, ...evidence } = current.evidence;
    const value = {
      ...current,
      evidence: {
        ...evidence,
        descendants,
        ...(liveWork.length ? { liveWork } : {}),
      },
    };
    this.#states.set(entityKey("session", id), value);
    upserts.push(value);
  }
  /** Own executions precede helpers. Only compare own work on an own row update. */
  #work(id: string, next?: LiveWork): LiveWork {
    const before = this.#sessionWork.get(id);
    const previous = before?.own ?? emptyLiveWork;
    const own = next?.length
      ? JSON.stringify(next) === JSON.stringify(previous) ? previous : next
      : next
      ? emptyLiveWork
      : previous;
    const helpers = this.#ancestorActivity.helpers(id);
    if (before?.own === own && before.helpers === helpers) return before.all;
    if (!own.length && !helpers.length) {
      this.#sessionWork.delete(id);
      return emptyLiveWork;
    }
    const all = !own.length
      ? helpers
      : !helpers.length
      ? own
      : [...own, ...helpers];
    this.#sessionWork.set(id, { own, helpers, all });
    return all;
  }
  #session(
    entry: IndexMetadata,
    verdict: ReturnType<SessionSupervision["session"]>,
    state: ProjectStatus,
    counts: EntityCounts,
    inputs: SessionInputs,
    opened: number | null | undefined,
  ): EntityState {
    const activity = entry.activity;
    const { cause, helper } = verdict;
    const items = inputs.items;
    const shells: RunningShells["items"] = items.flatMap((item) => {
      if (item.kind !== "shell") return [];
      const { kind: _kind, state: _state, ...shell } = item;
      return [shell];
    });
    const before = this.#states.get(entityKey("session", entry.id));
    const starts = items.flatMap((item) =>
      item.kind === "execution" && item.startedAt !== undefined
        ? [item.startedAt]
        : []
    );
    const previousRun = before?.evidence?.run;
    const startedAt = inputs.work
      ? starts.length ? Math.min(...starts) : undefined
      : previousRun?.startedAt;
    const liveWork = this.#work(
      entry.id,
      items.flatMap((item) =>
        item.kind === "execution" ? [{ ...item, kind: item.kind, state }] : []
      ),
    );
    const evidence: SessionEvidence = {
      ...(verdict.settlement ? { settlement: verdict.settlement } : {}),
      ...(inputs.continuation ? { continuation: true as const } : {}),
      ...(helper ? { helper } : {}),
      ...(helper === "needsYou"
        ? { waitingSince: before?.evidence?.waitingSince ?? Date.now() }
        : {}),
      ...(startedAt === undefined ? {} : {
        run: {
          startedAt,
          ...(!inputs.work && verdict.terminal >= startedAt
            ? { endedAt: verdict.terminal }
            : {}),
        },
      }),
      work: inputs.work,
      ...(inputs.work ? { workIDs: items.map(({ id }) => id) } : {}),
      ...(items.some(({ kind }) => kind === "execution")
        ? { nativeRun: true as const }
        : {}),
      permissions: inputs.permissions.length,
      nativePendingPermissions: inputs.nativePendingPermissions,
      questions: inputs.questions,
      descendants: this.#ancestorActivity.counts(entry.id),
      ...(this.#permissions.get(entry.id)?.slot?.kind === "holding"
        ? { permissionSlotHeld: true as const }
        : {}),
      requests: {
        permissions: inputs.permissions.map((id) => ({
          id: this.family.requestID?.(entry.id, "permission", id) ?? id,
        })),
        questions: inputs.questions > 0
          ? (activity?.inputs?.keys ?? []).map((id) => ({
            id: this.family.requestID?.(entry.id, "question", id) ?? id,
          }))
          : [],
      },
      ...(items.length > shells.length || liveWork.length ? { liveWork } : {}),
      ...(inputs.work && entry.status === "retry" && entry.retry
        ? { retry: { ...entry.retry } }
        : {}),
      ...(verdict.terminalFailure ? { failure: verdict.terminalFailure } : {}),
      // The diagnostic owner already selects current session-level error text.
      // Preserve its marker without interpreting that observation as a run outcome.
      ...(entry.attention.error ? { error: true as const } : {}),
    };
    const dependencies = inputs.dependencies;
    return {
      kind: "session",
      id: entry.id,
      state,
      ...(cause ? { cause } : {}),
      previous: !before
        ? "none"
        : before.state !== state
        ? before.state
        : before.previous,
      counts,
      ...(opened === undefined ? {} : {
        opened: true as const,
        ...(opened === null ? {} : { openedAt: opened }),
      }),
      ...(dependencies ? { dependencies } : {}),
      terminals: sessionTerminals(this.#terminalInventory, entry.id),
      ...(inputs.start === undefined ? {} : { runStartedAt: inputs.start }),
      ...(verdict.terminal ? { terminal: verdict.terminal } : {}),
      ...(verdict.runID ? { runID: verdict.runID } : {}),
      ...(verdict.outcome ? { outcome: verdict.outcome } : {}),
      ...(verdict.terminalOrigin
        ? { terminalOrigin: verdict.terminalOrigin }
        : {}),
      ...(verdict.terminalObservedLive === undefined
        ? {}
        : { terminalObservedLive: verdict.terminalObservedLive }),
      evidence,
      shells: shellTransition(shells),
    };
  }
  #setSession(value: EntityState): boolean {
    const key = entityKey("session", value.id);
    const before = this.#states.get(key);
    if (before?.evidence && value.evidence) {
      const { liveWork: oldWork, ...oldEvidence } = before.evidence;
      const { liveWork, ...evidence } = value.evidence;
      if (
        oldWork === liveWork &&
        JSON.stringify({ ...before, evidence: oldEvidence }) ===
          JSON.stringify({ ...value, evidence })
      ) return false;
    }
    this.#states.set(key, value);
    return true;
  }
  #set(value: EntityState): boolean {
    const key = entityKey(value.kind, value.id);
    if (JSON.stringify(this.#states.get(key)) === JSON.stringify(value)) {
      return false;
    }
    this.#states.set(key, value);
    return true;
  }
}
