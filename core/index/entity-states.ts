// SPDX-License-Identifier: LGPL-3.0-only
import {
  aggregateTransition,
  archiveEntityID,
  type ComposerLinkState,
  type DiscoveredRoot,
  discoveredRoot,
  type EntityCounts,
  entityKey,
  type EntityState,
  HELPER_LAMP_ORDER,
  HELPER_LAMP_STATE,
  type HelperDisposition,
  type IndexMetadata,
  projectPlacement,
  type ProjectStatus,
  type ProjectSummary,
  rollupStatus,
  type RunningShells,
  type SessionEvidence,
  shellTransition,
  taskEntityID,
  type TaskHelpers,
} from "@otk/protocol";
import type { SessionInputs, SessionSupervision } from "./supervision.ts";
import type { TerminalTracking } from "../terminals/tracking.ts";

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
  set: (run, delay) => setTimeout(run, delay),
  clear: (timer) => clearTimeout(timer as number),
};

/** Session family facts the owner borrows; it never scans the catalog. */
export interface EntityFamily {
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

/** Members of an aggregate by state; graced counts members blocked only by a
 * permission, and requests holds those permissions' identities, so an
 * aggregate shares its members' per-request grace (addendum 1). */
interface Tally {
  counts: EntityCounts;
  dependencies: number;
  graced: number;
  requests: Map<string, number>;
  runStarts: Map<number, number>;
}
/** One session's share of its aggregates. */
interface Contribution {
  counts: EntityCounts;
  dependencies: number;
  graced: number;
  requests: readonly string[];
  runStartedAt?: number;
}
interface TaskAssignment {
  key: string;
  ownerDirectory?: string;
}
function tally(): Tally {
  return {
    counts: own("none", false),
    dependencies: 0,
    graced: 0,
    requests: new Map(),
    runStarts: new Map(),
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
  /** Last published parent, so a moved or removed session updates its old family. */
  #parents = new Map<string, string>();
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
  /** Only currently running helpers, indexed by their explicit task owner. */
  #runningHelpers = new Map<string, Set<string>>();
  #discoveredOf = new Map<string, string>();
  #discoveredRoots = new Map<string, Map<string, DiscoveredRoot>>();
  #members = new Map<string, Set<string>>();
  #taskTallies = new Map<string, Tally>();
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
  ) {}
  get(key: string): EntityState | undefined {
    return this.#states.get(key);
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
    this.#parents.clear();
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
    this.#runningHelpers.clear();
    this.#discoveredOf.clear();
    this.#discoveredRoots.clear();
    this.#members.clear();
    this.#taskTallies.clear();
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
    const due = input?.fresh
      ? new Map(
        input.keys.map((
          id,
        ) => [id, previous?.due.get(id) ?? now + PERMISSION_GRACE_MS]),
      )
      : previous?.due ?? new Map<string, number>();
    const active: string[] = [];
    const through = previous?.through ?? -Infinity;
    let next = Infinity;
    // V1 can retire its fresh inventory between requests. That retires all
    // interactive evidence, but not the separate display reservation.
    for (const id of new Set(input?.fresh ? selected : [])) {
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
    for (const root of roots) {
      for (const id of this.family.descendants(root)) {
        this.#assign(id, this.#contribution(id), dirty, projects);
      }
    }
    this.#refreshTasks(dirty, upserts, removals);
    this.#refreshHelperProjects(projects, upserts);
    if (upserts.length || removals.length) this.publish(upserts, removals);
  }

  taskOf(id: string): string | undefined {
    return this.#assignments.get(id)?.key;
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
    const contribution = this.#contribution(id);
    if (before) {
      if (task) this.#list(before, task, -1);
      this.#addCheckout(before, contribution, -1);
    }
    if (checkout) {
      this.#checkoutOf.set(id, checkout);
      if (task) this.#list(checkout, task, 1);
      this.#addCheckout(checkout, contribution, 1);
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
    this.#placeArchive(facts.directory, upserts);
    if (upserts.length) this.publish(upserts, []);
  }

  drop(directory: string): void {
    const upserts: EntityState[] = [];
    this.#placement.delete(directory);
    this.#placeArchive(directory, upserts);
    const removals: string[] = [];
    for (const kind of ["checkout", "project"] as const) {
      const key = entityKey(kind, directory);
      if (this.#states.delete(key)) removals.push(key);
    }
    for (const leaf of this.#leaves.get(directory) ?? []) {
      this.#projectsOf.get(leaf)?.delete(directory);
    }
    this.#leaves.delete(directory);
    this.#forms.delete(directory);
    this.#checkoutDependencies.delete(directory);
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
    const verdict = this.supervision.session(
      entry,
      acknowledged,
      retainedTerminal,
      inputs,
      operation,
      opened !== undefined,
    );
    const upserts: EntityState[] = [], removals: string[] = [];
    const contribution = this.#contribution(entry.id);
    const parent = this.#parents.get(entry.id);
    const moved = parent !== entry.parentID;
    const admitted = !this.#own.has(entry.id);
    const relocated =
      this.taskOf(entry.id) === taskEntityID("session", entry.id) &&
      this.#discoveredOf.get(entry.id) !== this.#discoveredScope(entry.id);
    const previous = this.#states.get(entityKey("session", entry.id));
    const tasks = new Set<string>(), projects = new Set<string>();
    if (moved) {
      if (parent) this.#chain(parent, upserts);
      if (entry.parentID) this.#parents.set(entry.id, entry.parentID);
      else this.#parents.delete(entry.id);
    }
    if (entry.deleted) {
      this.#retire(entry.id, removals);
      this.#ancestors(entry.id, upserts);
    } else {
      const state = verdict.status;
      const counts = own(state, verdict.unseen === true);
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
      if (this.#set(value)) upserts.push(value);
      // Helper title, live-work and retry evidence may change without a count
      // change. Refresh only this family's ancestors, not the catalog.
      this.#ancestors(entry.id, upserts);
    }
    if (admitted || moved || relocated || entry.deleted) {
      for (
        const id of new Set([entry.id, ...this.family.descendants(entry.id)])
      ) {
        this.#assign(
          id,
          id === entry.id ? contribution : this.#contribution(id),
          tasks,
          projects,
        );
      }
    }
    const discovered = this.#discoveredOf.get(entry.id);
    if (discovered && this.#discoveredRoots.get(discovered)?.has(entry.id)) {
      this.#updateDiscoveredRoot(discovered, entry.id, tasks);
    }
    const current = this.#states.get(entityKey("session", entry.id));
    const task = this.taskOf(entry.id);
    if (
      task && (
        previous?.evidence?.helper !== current?.evidence?.helper ||
        current?.evidence?.helper && (
            previous?.evidence?.run?.startedAt !==
              current.evidence.run?.startedAt ||
            previous?.terminal !== current.terminal
          )
      )
    ) tasks.add(task);
    this.#contribute(entry.id, contribution, tasks, projects, upserts);
    this.#refreshTasks(tasks, upserts, removals);
    this.#refreshHelperProjects(projects, upserts);
    if (upserts.length || removals.length) this.publish(upserts, removals);
    return verdict;
  }
  /** A session left the index: its state is none and its entity is gone. */
  remove(id: string): void {
    const upserts: EntityState[] = [], removals: string[] = [];
    const contribution = this.#contribution(id);
    const parent = this.#parents.get(id);
    this.#retire(id, removals);
    if (parent) this.#chain(parent, upserts);
    const tasks = new Set<string>(), projects = new Set<string>();
    for (const member of new Set([id, ...this.family.descendants(id)])) {
      this.#assign(
        member,
        member === id ? contribution : this.#contribution(member),
        tasks,
        projects,
      );
    }
    this.#contribute(id, contribution, tasks, projects, upserts);
    this.#checkoutOf.delete(id);
    this.#refreshTasks(tasks, upserts, removals);
    this.#refreshHelperProjects(projects, upserts);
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
    };
  }
  #discoveredScope(root: string): string | undefined {
    const directory = this.rootDirectory(root);
    return directory ? taskEntityID("discovered", directory) : undefined;
  }
  /** Move the existing contribution before applying any change in its value. */
  #assign(
    id: string,
    contribution: Contribution,
    tasks: Set<string>,
    projects: Set<string>,
  ): void {
    const member = this.#own.has(id) ? this.membership(id) : undefined;
    const root = member?.kind === "unassigned" ? member.rootID : undefined;
    const previous = this.#assignments.get(id);
    const before = previous?.key;
    const ownerDirectory = member?.kind === "assigned"
      ? member.taskDirectory
      : undefined;
    const next = member?.kind === "assigned"
      ? taskEntityID("task", member.taskID)
      : root
      ? taskEntityID("session", root)
      : this.#own.has(id)
      ? `pending/${id}`
      : undefined;
    // Keep family supervision independent of the project-wide navigation lamp.
    // Both consume this one membership verdict and the same own contribution.
    const discovered = root ? this.#discoveredScope(root) : undefined;
    const oldDiscovered = this.#discoveredOf.get(id);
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
      next && (before !== next || previous?.ownerDirectory !== ownerDirectory)
    ) {
      this.#assignments.set(id, { key: next, ownerDirectory });
    } else if (!next) this.#assignments.delete(id);
    if (before === next) return;
    if (oldDiscovered && oldDiscovered === discovered) {
      if (before === taskEntityID("session", id)) {
        this.#removeDiscoveredRoot(discovered, id);
      }
      tasks.add(discovered);
    }
    const checkout = this.#checkoutOf.get(id);
    if (before) {
      this.#adjustMembership(before, id, contribution, -1, tasks);
      if (checkout) this.#list(checkout, before, -1);
    }
    if (next) {
      this.#adjustMembership(next, id, contribution, 1, tasks);
      if (checkout) this.#list(checkout, next, 1);
    }
  }

  #adjustMembership(
    group: string,
    id: string,
    value: Contribution,
    sign: 1 | -1,
    dirty: Set<string>,
  ): void {
    const members = this.#members.get(group) ?? new Set<string>();
    if (sign > 0) members.add(id);
    else members.delete(id);
    this.#members.set(group, members);
    this.#delta(group, value, sign, dirty);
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

  #packet?: { tasks: Set<string>; projects: Set<string> };

  /** Derive task rosters and foreign helper rollups once per publication packet. */
  publicationPacket(apply: () => void): void {
    if (this.#packet) {
      apply();
      return;
    }
    const { tasks, projects } = this.#packet = {
      tasks: new Set<string>(),
      projects: new Set<string>(),
    };
    try {
      apply();
    } finally {
      this.#packet = undefined;
      const upserts: EntityState[] = [], removals: string[] = [];
      this.#refreshTasks(tasks, upserts, removals);
      this.#refreshHelperProjects(projects, upserts);
      if (upserts.length || removals.length) this.publish(upserts, removals);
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
          if (discovered) this.#listingRevision++;
        }
        this.#taskTallies.delete(id);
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
          if (!this.#states.has(key)) this.#listingRevision++;
        } else value.helpers = this.#taskHelpers(this.#members.get(id)!);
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
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    for (const task of [assignment?.key, this.#discoveredOf.get(id)]) {
      if (!task) continue;
      this.#delta(task, before, -1, tasks);
      this.#delta(task, after, 1, tasks);
    }
    const checkout = this.#checkoutOf.get(id);
    if (checkout) {
      this.#addCheckout(checkout, before, -1);
      this.#addCheckout(checkout, after, 1);
      this.#checkout(checkout, upserts);
    }
    add(this.#global, before, -1);
    add(this.#global, after, 1);
    const value = this.#aggregate("global", "global", this.#global, 0);
    if (this.#set(value)) upserts.push(value);
  }
  #addCheckout(checkout: string, value: Contribution, sign: 1 | -1): void {
    const total = this.#checkoutTallies.get(checkout) ?? tally();
    add(total, value, sign);
    if (
      total.counts.blocked || total.counts.working || total.counts.finished ||
      total.counts.unseen || total.dependencies || total.runStarts.size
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
    if (!!before !== !!count) this.#listingRevision++;
  }
  #checkout(directory: string, upserts: EntityState[]): void {
    const value = this.#aggregate(
      "checkout",
      directory,
      this.#checkoutTallies.get(directory) ?? tally(),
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
    for (const leaf of leaves) {
      const local = this.#checkoutTallies.get(leaf);
      if (local) add(members, local, 1);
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
  #refreshHelperProjects(projects: Set<string>, upserts: EntityState[]): void {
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
  #project(directory: string, upserts: EntityState[]): void {
    const leaves = this.#leaves.get(directory) ?? [directory];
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
    if (this.#set(value)) upserts.push(value);
    const program = this.#programOf.get(directory);
    if (program) this.#program(program, upserts);
  }
  #program(id: string, upserts: EntityState[]): void {
    const leaves = new Set(
      this.#programProjects.get(id)!.flatMap((directory) =>
        this.#leaves.get(directory) ?? [directory]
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
  #placeArchive(directory: string, upserts: EntityState[]): void {
    const facts = this.#placement.get(directory),
      before = this.#archiveOf.get(directory);
    const state = this.#states.get(entityKey("checkout", directory));
    const next = facts &&
        projectPlacement({
            lifecycle: facts,
            status: state?.state ?? "none",
            dependencies: state?.dependencies,
            liveWork: state?.liveWork,
            inactive: false,
            hasSessions: false,
          }).section === "archived"
      ? archiveEntityID(facts)
      : undefined;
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
    for (const id of new Set([before, next])) {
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
    this.#parents.delete(id);
    this.#graced.delete(id);
    const key = entityKey("session", id);
    if (this.#states.delete(key)) removals.push(key);
  }
  #ancestors(id: string, upserts: EntityState[]): void {
    for (const parent of this.family.ancestors(id)) {
      this.#refresh(parent, upserts);
    }
  }

  #taskHelpers(members: ReadonlySet<string>): TaskHelpers {
    const groups: Record<HelperDisposition, EntityState[]> = {
      running: [],
      needsYou: [],
      finished: [],
      opened: [],
    };
    for (const id of members) {
      const state = this.#states.get(entityKey("session", id));
      const helper = state?.evidence?.helper;
      if (helper) groups[helper].push(state);
    }
    const active = (a: EntityState, b: EntityState) =>
      (a.evidence?.run?.startedAt ?? Infinity) -
        (b.evidence?.run?.startedAt ?? Infinity) ||
      (this.family.getMetadata(a.id)?.timeCreated ?? Infinity) -
        (this.family.getMetadata(b.id)?.timeCreated ?? Infinity) ||
      a.id.localeCompare(b.id);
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
      ids: HELPER_LAMP_ORDER.flatMap((kind) =>
        groups[kind].sort(
          kind === "finished"
            ? (a, b) =>
              (b.terminal ?? 0) - (a.terminal ?? 0) || a.id.localeCompare(b.id)
            : kind === "opened"
            ? (a, b) => a.id.localeCompare(b.id)
            : active,
        ).map(({ id }) => id)
      ),
    };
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
  #chain(id: string, upserts: EntityState[]): void {
    this.#refresh(id, upserts);
    this.#ancestors(id, upserts);
  }
  #refresh(id: string, upserts: EntityState[]): void {
    const current = this.#states.get(entityKey("session", id));
    if (!current?.evidence) return;
    const descendants = this.#descendants(id);
    const liveWork = [
      ...(current.evidence.liveWork ?? []).filter((item) =>
        item.kind !== "helper"
      ),
      ...this.#helpers(id),
    ];
    if (
      JSON.stringify(descendants) ===
        JSON.stringify(current.evidence.descendants) &&
      JSON.stringify(liveWork) ===
        JSON.stringify(current.evidence.liveWork ?? [])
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
  #descendants(id: string): EntityCounts {
    const sum = own("none", false);
    for (const child of this.family.descendants(id)) {
      if (child === id) continue;
      const counts = this.#own.get(child);
      if (!counts) continue;
      sum.blocked += counts.blocked;
      sum.working += counts.working;
      sum.finished += counts.finished;
      sum.unseen += counts.unseen;
    }
    return sum;
  }
  #helpers(id: string): NonNullable<SessionEvidence["liveWork"]> {
    return [...this.family.descendants(id)].flatMap((child) => {
      if (child === id) return [];
      const value = this.#states.get(entityKey("session", child));
      if (!value?.evidence?.work) return [];
      const metadata = this.family.getMetadata(child);
      const startedAt = value.evidence.liveWork?.find((item) =>
        item.kind === "execution"
      )?.startedAt;
      return [{
        id: child,
        kind: "helper" as const,
        label: "Helper",
        title: metadata?.title ?? child,
        ...(startedAt === undefined ? {} : { startedAt }),
        state: value.state,
      }];
    }).sort((a, b) =>
      (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id)
    );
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
    const helpers = this.#helpers(entry.id);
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
      questions: inputs.questions,
      descendants: this.#descendants(entry.id),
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
      ...(items.length > shells.length || helpers.length
        ? {
          liveWork: [
            ...items.flatMap((item) =>
              item.kind === "execution"
                ? [{ ...item, kind: item.kind, state }]
                : []
            ),
            ...helpers,
          ],
        }
        : {}),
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
      ...(activity?.runID && verdict.terminal === activity.terminal
        ? { runID: activity.runID }
        : {}),
      ...(verdict.outcome ? { outcome: verdict.outcome } : {}),
      ...(verdict.terminalOrigin
        ? { terminalOrigin: verdict.terminalOrigin }
        : {}),
      evidence,
      shells: shellTransition(shells),
    };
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
