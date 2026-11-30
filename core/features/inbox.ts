// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AcknowledgeScope,
  entityKey,
  entityRequiresVisibility,
  entityRetainsTranscript,
  entityRetainsVisibility,
  type EntityState,
  errorMessage,
  type InboxBaseline,
  type InboxOp,
  type InboxSnapshot,
  type IndexEntry,
  type IndexMetadata,
  isAssignedTaskRoot,
  isSessionID,
  type ProjectMove,
  type ProjectRecord,
  type ProjectSummary,
  type ServerFrame,
  type TaskDestination,
  taskEntityID,
  type TaskRecord,
  type ViewLease,
} from "@otk/protocol";
import { HarnessError } from "@otk/harness";
import type {
  Checkouts,
  Finishes,
  ProgramStore,
  Projects,
  ProjectTemplates,
  Seen,
  StoreWrite,
  Tasks,
} from "@otk/store";
import { ProjectOrderStore, StorageFailure } from "@otk/store";
import type { IndexStore } from "../index/store.ts";
import { ProjectSummaries } from "../index/project-summaries.ts";
import { SessionSupervision } from "../index/supervision.ts";
import { EntityStates } from "../index/entity-states.ts";
import { ProjectIdentity } from "../index/project-identity.ts";
import { ProjectOrder } from "./project-order.ts";
import { ProjectPrograms } from "./programs.ts";
import type { ProgramContainerRuntime } from "./program-container-runtime.ts";
import type { FrameSource } from "../ws/connections.ts";
import type { RpcRegistry } from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import { pathTemplate, projectPath, scanProjects } from "./project-scan.ts";
import {
  localExecution,
  localResultExecution,
  localWrite,
  metadataReceipt,
  nativeEffect,
  nativeExecution,
  preparedLocalExecution,
  readExecution,
} from "../requests/policies.ts";
import {
  acknowledgeReceipt,
  closedReceipt,
  movedTaskReceipt,
  openedReceipt,
  projectReceipt,
  projectSessionReceipt,
  seenReceipt,
  taskReceipt,
  tasksReceipt,
  templatesReceipt,
  visitReceipt,
} from "./inbox-receipts.ts";
import { receiptTarget } from "./placed-target.ts";
import { taskCreate } from "./task-create.ts";
import {
  admitCreated,
  createdReceipt,
  requireSessionSource,
} from "./session-receipts.ts";
import type { ContentSession } from "@otk/protocol";
import type { RpcContext } from "../ws/registry.ts";
import type {
  TerminalChange,
  TerminalTracking,
} from "../terminals/tracking.ts";
export interface InboxStores {
  projects: Projects;
  tasks: Tasks;
  seen: Seen;
  finishes: Finishes;
  templates: ProjectTemplates;
  checkouts?: Checkouts;
  programs?: ProgramStore;
}
const orderMoveReceipt = metadataReceipt("project-order-move", (value) => {
  if (value !== true) throw new TypeError("Invalid project move receipt");
  return true;
});
/** A received operation's target: its session, or its project directory. */
interface OperationTarget {
  kind: "session" | "directory";
  id: string;
}
interface InboxMaps {
  entities: Map<string, EntityState>;
  summaries: Map<string, ProjectSummary>;
  projects: Map<string, ProjectRecord>;
  tasks: Map<string, TaskRecord>;
  seen: Map<string, number>;
  finishes: Map<string, number>;
}
interface InboxAssembly {
  dirty: Map<string, { kind: keyof InboxMaps; id: string }>;
  overflow: boolean;
}
interface InboxPublication {
  value: InboxOp;
  directory?: string;
  sessionID?: string;
  taskID?: string;
}
/** Application-owned metadata only; the index remains the sole session owner. */
export class InboxFeature implements FrameSource {
  #createTaskSession: ReturnType<typeof taskCreate>;
  #taskScopes = new Map<string, () => ViewLease>();
  #taskProjects = new Map<string, readonly TaskRecord[]>();
  *#listedTasks(view: ViewLease): Iterable<string> {
    const directory = this.#directory(view);
    if (!directory) return;
    for (
      const scope of new Set([
        directory,
        ...(this.summaries.values.get(directory)?.scopes ?? []),
      ])
    ) {
      const leaf = this.summaries.leaf(scope);
      yield* this.states.listed(leaf);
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
  retained(): readonly string[] {
    return [
      ...new Set([
        ...[...this.#finishes].filter(([id]) => this.#unseen(id, this.user))
          .map(([id]) => id),
        ...this.#terminalSource?.counts.sessions.keys() ?? [],
      ]),
    ];
  }
  #unseen(id: string, user: string): boolean {
    const entry = this.index.getMetadata(id);
    const published = user === this.user &&
      this.states.get(entityKey("session", id));
    if (published) return published.counts.unseen > 0;
    // Before native hydration, retained history remains conservatively unseen.
    return this.supervision.session(
      entry ?? {
        id,
        directory: "",
        projectID: "",
        title: "",
        archived: false,
        timeCreated: 0,
        timeUpdated: 0,
        status: "idle",
        attention: {
          permissions: 0,
          questions: 0,
          childPermissions: 0,
          childQuestions: 0,
        },
      },
      this.#seenTerminal(id, user),
      this.#finishes.get(id) ?? 0,
    ).unseen === true;
  }
  #seenTerminal(id: string, user: string): number {
    const runID = this.index.getMetadata(id)?.activity?.runID;
    return runID
      ? this.stores.seen.runTerminal(user, id, runID)
      : this.#seen.get(user)?.get(id) ?? 0;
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
    const ids = new Set<string>();
    // Mandatory family attention follows native ancestry across checkout scopes,
    // independently of checkout-local task membership. These are scalar leases.
    if (view.selected) {
      for (const id of this.index.descendants(view.selected)) {
        const entry = this.index.getMetadata(id);
        if (
          id !== view.selected && !entry?.deleted &&
          entityRetainsVisibility(this.states.get(entityKey("session", id)))
        ) ids.add(id);
      }
    }
    for (
      const task of this.#projectTasks(
        directory,
        view.selected ? [view.selected] : [],
      )
    ) {
      for (const id of task.sessions) ids.add(id);
      if (task.reopenSession && !task.closed) ids.add(task.reopenSession);
    }
    for (
      const scope of this.summaries.values.get(directory)?.scopes ?? [directory]
    ) {
      for (const id of this.#terminalSource?.owners(scope) ?? []) {
        if (!this.index.getMetadata(id)?.deleted) ids.add(id);
      }
    }
    for (
      const entry
        of (this.summaries.values.get(directory)?.scopes ?? [directory])
          .flatMap((scope) => this.index.catalog(scope))
    ) {
      if (entry.deleted) continue;
      if (
        entityRetainsVisibility(
          this.states.get(entityKey("session", entry.id)),
        )
      ) {
        ids.add(entry.id);
      }
    }
    return [...ids];
  }
  project(entry: IndexEntry, _view: ViewLease): IndexEntry {
    return {
      ...entry,
      hierarchy: this.index.hierarchy.node(entry.id),
    };
  }
  #sessionForView(id: string, selected?: string): EntityState | undefined {
    const value = this.states.get(entityKey("session", id));
    return value && id === selected
      ? { ...value, composerLink: this.states.composerLink(id) }
      : value;
  }
  open(
    view: () => ViewLease,
    id: string,
    entries: () => ReadonlySet<string>,
  ): FrameSource {
    this.#taskScopes.set(id, view);
    const listeners = new Set<(frame: ServerFrame) => void>();
    let revision = 0;
    let deliveredTasks = new Map<string, TaskRecord>();
    let deliveredTaskStates = new Map<string, EntityState>();
    let deliveredListing = this.states.listingRevision;
    const reconcileTaskStates = (): InboxOp[] => {
      if (!delivered) return [];
      const ops: InboxOp[] = [], next = new Map<string, EntityState>();
      for (const id of this.#listedTasks(view())) {
        const key = entityKey("task", id);
        const value = this.states.get(key);
        if (!value || next.has(key)) continue;
        next.set(key, value);
        if (value !== deliveredTaskStates.get(key)) {
          ops.push({ op: "entity.upsert", value });
        }
      }
      for (const key of deliveredTaskStates.keys()) {
        if (!next.has(key)) ops.push({ op: "entity.remove", key });
      }
      deliveredTaskStates = next;
      deliveredListing = this.states.listingRevision;
      return ops;
    };
    type Facts = {
      seen?: number;
      finish?: number;
      entity?: EntityState;
    };
    let delivered: Map<string, Facts> | undefined;
    const deliveredLease = new Set<string>();
    let deliveredSelection: string | undefined;
    // Marks follow the index lease; entities follow its union with D82. Each
    // pass compares only the named sessions, including explicit retirements.
    const reconcileSessions = (
      ids: Iterable<string>,
      leased: ReadonlySet<string>,
    ): InboxOp[] => {
      if (!delivered) return [];
      const ops: InboxOp[] = [];
      for (const id of ids) {
        const inView = leased.has(id), before = delivered.get(id);
        const entity = this.#sessionForView(id, view().selected);
        const current: Facts = {
          seen: inView ? this.#seen.get(this.user)?.get(id) : undefined,
          finish: inView ? this.#finishes.get(id) : undefined,
          entity: inView || entityRetainsTranscript(entity)
            ? entity
            : undefined,
        };
        if (current.seen !== undefined && current.seen !== before?.seen) {
          ops.push({ op: "seen", sessionID: id, time: current.seen });
        }
        if (current.finish !== undefined && current.finish !== before?.finish) {
          ops.push({ op: "finish", sessionID: id, time: current.finish });
        }
        if (JSON.stringify(current.entity) !== JSON.stringify(before?.entity)) {
          ops.push(
            current.entity
              ? { op: "entity.upsert", value: current.entity }
              : { op: "entity.remove", key: entityKey("session", id) },
          );
        }
        if (inView) deliveredLease.add(id);
        else deliveredLease.delete(id);
        if (inView || current.entity) delivered.set(id, current);
        else delivered.delete(id);
      }
      return ops;
    };
    const reconcileTasks = (): InboxOp[] => {
      if (!delivered) return [];
      const ops: InboxOp[] = [];
      const scope = view(), directory = this.#directory(scope);
      const tasks = new Map(
        (directory ? this.#projectTasks(directory, entries()) : []).map((
          task,
        ) => [task.id, task]),
      );
      for (const id of deliveredTasks.keys()) {
        if (!tasks.has(id)) ops.push({ op: "task.remove", id });
      }
      for (const [id, task] of tasks) {
        if (JSON.stringify(deliveredTasks.get(id)) !== JSON.stringify(task)) {
          ops.push({ op: "task.upsert", task: structuredClone(task) });
        }
      }
      deliveredTasks = new Map(
        [...tasks].map(([id, task]) => [id, structuredClone(task)]),
      );
      return ops;
    };
    const emit = (frame: ServerFrame) => {
      for (const listener of listeners) listener(frame);
    };
    const emitOps = (ops: InboxOp[], admitted = false) => {
      if (!ops.length) return;
      const from = revision;
      revision += ops.length;
      emit({
        t: "inbox.patch",
        generation: this.#generation,
        from,
        revision,
        ops,
        ...(admitted ? { admitted: true as const } : {}),
      });
    };
    const baseline = (): InboxBaseline => {
      this.#flush();
      const scope = view(), leased = entries(), inbox = this.get(scope, leased);
      deliveredTasks = new Map(
        inbox.tasks.map((task) => [task.id, structuredClone(task)]),
      );
      deliveredTaskStates = new Map(
        Object.entries(inbox.entities ?? {}).filter(([, value]) =>
          value.kind === "task"
        ),
      );
      deliveredListing = this.states.listingRevision;
      deliveredLease.clear();
      for (const id of leased) deliveredLease.add(id);
      deliveredSelection = scope.selected;
      delivered = new Map<string, Facts>([...leased].map((id) => [id, {
        seen: inbox.seen[id],
        finish: inbox.finishes[id],
        entity: inbox.entities?.[entityKey("session", id)],
      }]));
      for (const entity of Object.values(inbox.entities ?? {})) {
        if (entity.kind !== "session") continue;
        const facts = delivered.get(entity.id);
        if (facts) facts.entity = entity;
        else delivered.set(entity.id, { entity });
      }
      return {
        generation: this.#generation,
        revision,
        epoch: view().epoch,
        summaryRevision: this.#summaryRevision,
        inbox,
      };
    };
    this.#views.set(id, baseline);
    const stop = this.listen((frame) => {
      if (frame.t === "inbox.settlement" && !delivered) return;
      if (frame.t !== "inbox.patch") emit(frame);
    });
    const publish = (changes: readonly InboxPublication[]) => {
      if (!delivered) return;
      const scope = view(),
        directory = this.#directory(scope);
      const ops = changes.filter((change) =>
        change.sessionID === undefined && change.taskID === undefined
      )
        .filter((change) =>
          change.directory !== undefined
            ? directory !== undefined &&
              (this.summaries.values.get(directory)?.scopes ?? [directory])
                .includes(change.directory)
            : true
        ).map((change) => change.value).filter((op) =>
          !(op.op === "entity.upsert" && op.value.kind === "task") &&
          !(op.op === "entity.remove" &&
            op.key.startsWith(entityKey("task", "")))
        );
      const listingChanged = deliveredListing !== this.states.listingRevision;
      for (const { value } of listingChanged ? [] : changes) {
        if (value.op !== "entity.upsert" || value.value.kind !== "task") {
          continue;
        }
        const key = entityKey("task", value.value.id);
        if (!deliveredTaskStates.has(key)) continue;
        deliveredTaskStates.set(key, value.value);
        ops.push(value);
      }
      const sessions = new Set(
        changes.flatMap((change) =>
          change.sessionID === undefined ? [] : [change.sessionID]
        ),
      );
      if (
        scope.selected &&
        (listingChanged ||
          changes.some(({ value }) =>
            value.op === "entity.upsert" && value.value.kind === "task" ||
            value.op === "entity.remove" && value.key.startsWith("task:")
          ))
      ) sessions.add(scope.selected);
      // Task projection can scan the scope's catalog, so it runs only when a
      // task itself changed, never for every publication.
      emitOps([
        ...ops,
        ...reconcileSessions(sessions, entries()),
        ...(listingChanged ||
            changes.some((change) => change.taskID !== undefined)
          ? reconcileTasks()
          : []),
        ...(listingChanged ? reconcileTaskStates() : []),
      ]);
    };
    this.#publications.add(publish);
    // One coalesced pass per microtask, sized to what changed: the index view
    // names the rows a patch admits or retires, view and topology changes
    // re-project tasks, and only a lease snapshot reconciles the whole lease.
    let entriesScheduled = false, wholeLease = false, taskTopology = false;
    const named = new Set<string>();
    const schedule = () => {
      if (entriesScheduled) return;
      entriesScheduled = true;
      queueMicrotask(() => {
        entriesScheduled = false;
        const whole = wholeLease,
          tasksOnly = taskTopology,
          ids = new Set(named);
        wholeLease = taskTopology = false;
        named.clear();
        if (!this.#views.has(id)) return;
        // Publish queued live changes before reading known admission facts.
        this.#flush();
        // Facts for newly leased rows are known state, not new events.
        const leased = entries(), selected = view().selected;
        if (selected !== deliveredSelection) {
          if (deliveredSelection) ids.add(deliveredSelection);
          if (selected) ids.add(selected);
          deliveredSelection = selected;
        }
        if (whole) {
          for (const id of deliveredLease) ids.add(id);
          for (const id of leased) ids.add(id);
        }
        emitOps(reconcileSessions(ids, leased), true);
        if (whole || tasksOnly) {
          emitOps([...reconcileTasks(), ...reconcileTaskStates()]);
        }
      });
    };
    const entriesChanged = (rows?: readonly string[]) => {
      if (!delivered) return;
      if (rows) {
        if (!rows.length) return;
        for (const row of rows) named.add(row);
      } else wholeLease = true;
      schedule();
    };
    const topologyChanged = () => {
      if (!delivered) return;
      taskTopology = true;
      schedule();
    };
    let rowsScheduled = false;
    const rowsChanged = () => {
      if (rowsScheduled) return;
      rowsScheduled = true;
      const directory = this.#directory(view());
      queueMicrotask(() => {
        rowsScheduled = false;
        if (
          directory && this.#views.has(id) &&
          directory === this.#directory(view())
        ) {
          emit({ t: "sessions.changed", directory });
        }
      });
    };
    const stopRows = this.index.observe((entry, previous, delta) => {
      if (delta) return;
      const directory = this.#directory(view());
      const scopes = this.summaries.values.get(directory ?? "")?.scopes ??
        (directory ? [directory] : []);
      const local = scopes.some((scope) =>
        entry.directory === scope || previous?.directory === scope
      );
      // Lease membership arrives as index frames. Only a parent link or a
      // moved, re-projected or deleted row can move inherited task
      // membership; those re-project tasks without scanning the lease.
      if (
        (!previous || entry.parentID !== previous.parentID ||
          entry.directory !== previous.directory ||
          entry.projectID !== previous.projectID ||
          JSON.stringify(entry.deleted) !== JSON.stringify(previous.deleted))
      ) topologyChanged();
      if (!local) return;
      if (
        !previous || entry.title !== previous.title ||
        entry.parentID !== previous.parentID ||
        entry.directory !== previous.directory ||
        entry.timeUpdated !== previous.timeUpdated ||
        JSON.stringify(entry.deleted) !== JSON.stringify(previous.deleted)
      ) rowsChanged();
    });
    const stopRemoval = this.index.observeRemoval(() => {
      topologyChanged();
      rowsChanged();
    });
    // Cached page structures carry task ownership too. Reproject a demanded
    // page after membership changes, through the existing list resource owner.
    const stopTasks = this.stores.tasks.listen(rowsChanged);
    const hydrate = async (signal?: AbortSignal) => {
      const scope = view();
      const keys = new Set([
        ...this.keys(scope),
        ...scope.crumbs,
        ...scope.rows,
        ...(scope.selected ? [scope.selected] : []),
      ]);
      // A new view epoch needs a new projection, not a reread of the live
      // index. Still acquire genuinely missing members and their ancestry.
      const missing: string[] = [];
      for (const key of keys) {
        const metadata = this.index.getMetadata(key);
        if (!metadata) missing.push(key);
        else if (metadata.parentID) keys.add(metadata.parentID);
      }
      if (missing.length) await this.hydrate?.(missing, signal);
    };
    return {
      entriesChanged,
      // A view change re-projects tasks; rows it admits arrive as frames.
      viewChanged: topologyChanged,
      snapshot: async (signal) => {
        await hydrate(signal);
        const value = baseline();
        return { t: "inbox.snapshot", ...value };
      },
      listen: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      close: () => {
        delivered = undefined;
        deliveredTasks.clear();
        deliveredTaskStates.clear();
        stop();
        this.#publications.delete(publish);
        stopRows();
        stopRemoval();
        stopTasks();
        listeners.clear();
        this.#views.delete(id);
        this.#taskScopes.delete(id);
      },
    };
  }
  #listeners = new Set<(frame: ServerFrame) => void>();
  #publications = new Set<(changes: readonly InboxPublication[]) => void>();
  #stops: (() => void)[] = [];
  #scheduled = false;
  #generation = crypto.randomUUID();
  #revision = 0;
  #pending = new Map<string, InboxPublication>();
  #summaryPending = new Map<string, ProjectSummary | null>();
  #summaryRevision = 0;
  #projects = new Map<string, ProjectRecord>();
  #tasks = new Map<string, TaskRecord>();
  #templates: string[] = [];
  #closed = false;
  #discovered: string[] = [];
  #discoveryError = "";
  #scanVersion = 0;
  #policies: ReturnType<Projects["policies"]> = [];
  #seen = new Map<string, Map<string, number>>();
  #opened = new Map<string, Set<string>>();
  #finishes = new Map<string, number>();
  readonly supervision: SessionSupervision;
  #terminalSource?: Pick<TerminalTracking, "counts" | "listen" | "owners">;
  #dependencyOwners = new Set<string>();
  #dependencyTask?: Promise<void>;
  #dependencyAbort = new AbortController();
  terminalDependencies(
    source: Pick<TerminalTracking, "counts" | "listen" | "owners">,
  ): void {
    this.#terminalSource = source;
    this.states.terminalOwners((id) => source.counts.sessions.get(id) ?? 0);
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
          const ids = [...this.#dependencyOwners].slice(
            0,
            this.snapshotRows ?? 128,
          );
          for (const id of ids) this.#dependencyOwners.delete(id);
          const missing = ids.filter((id) =>
            !this.index.getMetadata(id) && source.counts.sessions.has(id)
          );
          if (missing.length) {
            try {
              await this.hydrate?.(missing, signal);
            } catch (cause) {
              if (!signal.aborted) {
                console.error("Terminal owner hydration failed", cause);
              }
            }
          }
          if (this.#closed || signal.aborted) {
            return;
          }
          for (const id of ids) {
            const entry = this.index.getMetadata(id);
            if (entry) this.#observe(entry, entry);
            this.summaries.mark(id);
          }
          if (this.#dependencyOwners.size) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          }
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
      changedSessions: [...source.counts.sessions.keys()],
      changedCheckouts: [...source.counts.checkouts.keys()],
    });
  }
  async stopDependencies(): Promise<void> {
    this.#dependencyAbort.abort();
    this.#dependencyOwners.clear();
    await this.#dependencyTask;
  }
  /** Borrow the same per-user evidence projection as lamps and mandatory tabs. */
  taskIsOpen(id: string): boolean {
    const task = this.index.hierarchy.node(id)?.taskID;
    return !task || !this.#tasks.get(task)?.closed;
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
  #settlements = new Map<string, import("@otk/protocol").SessionSettlement>();
  #settlementPending = new Map<
    string,
    import("@otk/protocol").SessionSettlement | null
  >();
  #settlementRevision = 0;
  #settlement(id: string, value?: import("@otk/protocol").SessionSettlement) {
    const before = this.#settlements.get(id);
    if (JSON.stringify(before) === JSON.stringify(value)) return;
    if (value) this.#settlements.set(id, value);
    else this.#settlements.delete(id);
    this.#settlementPending.set(id, value ?? null);
    this.#schedule();
  }
  /** Projection keys for the socket baseline, not a second entity store. */
  #entityPublication = new Set<string>();
  /** Session rows follow the view lease. Its scalar settlement edge also
   * drives connection-wide notification channels without acquiring a row. */
  #entities(
    upserts: readonly EntityState[],
    removals: readonly string[],
  ): void {
    for (const value of upserts) {
      const key = entityKey(value.kind, value.id);
      if (
        value.kind === "session"
          ? entityRetainsTranscript(value)
          : value.kind !== "task"
      ) {
        this.#entityPublication.add(key);
      } else this.#entityPublication.delete(key);
      if (value.kind === "session") {
        this.#settlement(value.id, value.evidence?.settlement);
      }
      this.#capture("entities", key);
      this.#queue(
        `entity:${key}`,
        { op: "entity.upsert", value },
        value.kind === "session" ? { sessionID: value.id } : {},
      );
    }
    const session = entityKey("session", "");
    for (const key of removals) {
      this.#entityPublication.delete(key);
      if (key.startsWith(session)) this.#settlement(key.slice(session.length));
      this.#capture("entities", key);
      this.#queue(
        `entity:${key}`,
        { op: "entity.remove", key },
        key.startsWith(session) ? { sessionID: key.slice(session.length) } : {},
      );
    }
  }
  #assemblies = new Set<InboxAssembly>();
  #user = "";
  readonly states: EntityStates;
  readonly summaries: ProjectSummaries;
  readonly projectOrder: ProjectOrder;
  readonly programs?: ProjectPrograms;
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
    ) => Promise<void>,
    readonly discoveryProject?: (directory: string, active: boolean) => void,
    entityClock?: EntityStates["clock"],
    programContainers?: ProgramContainerRuntime,
    requests?: import("@otk/store").Requests,
  ) {
    this.#createTaskSession = taskCreate(stores.tasks, index, requests);
    this.supervision = new SessionSupervision((id) =>
      index.projectInstance(id)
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
      (id) => !!this.#opened.get(this.user)?.has(id),
      (id) => this.index.hierarchy.node(id)?.membership,
      (id) => this.index.hierarchy.directory(id),
    );
    const identityOwner = new ProjectIdentity(
      stores.checkouts,
      index.defaultInstance,
    );
    const order = new ProjectOrderStore(
      stores.projects.db,
      (user, retired, survivor, tx) =>
        this.programs?.mergeExecution(user, retired, survivor, tx),
    );
    this.projectOrder = new ProjectOrder(order, identityOwner);
    if (stores.programs) {
      const programs = this.programs = new ProjectPrograms(
        stores.programs,
        order,
        identityOwner,
        programContainers,
      );
      this.#stops.push(programs.listen((user) => {
        if (user === this.#user) this.states.programs(programs.groups(user));
      }));
    }
    this.#identity();
    this.#tasks = new Map(stores.tasks.list().map((task) => [task.id, task]));
    this.#templates = stores.templates.list();
    this.#policies = stores.projects.policies();
    this.#finishes = new Map(Object.entries(stores.finishes.tokens()));
    for (const { user, session, time, opened } of stores.seen.tokens()) {
      const marks = this.#seen.get(user) ?? new Map<string, number>();
      marks.set(session, time);
      this.#seen.set(user, marks);
      if (opened) this.#recordOpened(user, session, true);
    }
    this.summaries = new ProjectSummaries(
      (id) => ({
        seen: this.#seenTerminal(id, this.user),
        finish: this.#finishes.get(id) ?? 0,
      }),
      (summary) => {
        this.#taskProjects.delete(summary.directory);
        this.#discoveryProject(summary.directory, summary);
        this.#capture("summaries", summary.directory);
        this.#summaryPending.set(summary.directory, summary);
        this.#schedule();
      },
      (directory) => {
        this.#capture("summaries", directory);
        this.#summaryPending.set(directory, null);
        this.#schedule();
      },
      this.supervision,
      identityOwner,
      (id) => index.projectInstance(id),
      this.states,
      undefined,
      (directories, revised) => {
        this.projectOrder.admit(this.user, directories, revised);
        if (revised) this.programs?.identityChanged(this.user);
      },
    );
    this.index.hierarchy.configure(
      this.summaries.identity,
      () => [...this.#tasks.values()],
      (id) =>
        entityRequiresVisibility(this.states.get(entityKey("session", id))),
      this.#createTaskSession.pending,
    );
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
      index.observeCatalogAdmission((entries) =>
        this.#admitCatalogFinishes(entries)
      ),
      index.observeDirectories((directories) =>
        this.projectOrder.admit(this.user, directories)
      ),
      index.observe((entry, previous, delta) => {
        if (
          delta &&
          JSON.stringify(entry.deleted) === JSON.stringify(previous?.deleted)
        ) return;
        this.#observe(entry, previous);
        const { digest: _digest, ...metadata } = entry;
        for (const affected of this.summaries.entry(metadata)) {
          // The same activity now belongs to its revised checkout projection.
          this.#observe(affected, affected);
        }
        if (previous && entry.parentID !== previous.parentID) {
          this.summaries.refresh();
        }
      }),
      index.observeRemoval((id) => {
        this.summaries.remove(id);
      }),
      index.observeAuthority((value, instance) => {
        this.summaries.authority(value, instance);
      }),
      index.observeSeeds((values, instance) => {
        for (const entry of this.summaries.seed(values, instance)) {
          this.index.hierarchy.entry(entry);
          this.#observe(entry);
        }
        this.index.hierarchy.invalidate();
      }),
      index.observeProjectMetadata((project, source, instance) =>
        this.summaries.metadata(project, source, instance)
      ),
      stores.projects.listen((change) => {
        this.#identity();
        this.projectOrder.admit(
          change.user,
          change.upsert.map((project) => project.directory),
        );
        for (const project of change.upsert) {
          this.summaries.ensure(project.directory);
          const known = this.#policies.find((policy) =>
            policy.user === change.user &&
            policy.directory === project.directory
          );
          if (known) known.inactive = project.inactive;
          else {this.#policies.push({
              user: change.user,
              directory: project.directory,
              inactive: project.inactive,
            });}
          if (change.user === this.#user) {
            this.#projects.set(project.directory, project);
            this.#discoveryProject(project.directory);
            this.#capture("projects", project.directory);
            this.#queue(`project:${project.directory}`, {
              op: "project.upsert",
              project,
            });
          }
        }
        for (const directory of change.remove) {
          this.#policies = this.#policies.filter((p) =>
            p.user !== change.user || p.directory !== directory
          );
          if (change.user === this.#user) {
            this.#projects.delete(directory);
            this.#discoveryProject(directory);
            this.#capture("projects", directory);
            this.#queue(`project:${directory}`, {
              op: "project.remove",
              directory,
            });
          }
        }
        this.#summaryDirectories();
      }),
      stores.finishes.listen(({ session, time, terminal }) => {
        // A reentrant write can deliver a newer notification first.
        if (
          terminal === undefined || time < (this.#finishes.get(session) ?? 0)
        ) {
          return;
        }
        this.#finishes.set(session, time);
        this.summaries.mark(session);
        this.#capture("finishes", session);
        this.#queue(`finish:${session}`, {
          op: "finish",
          sessionID: session,
          time,
        }, { sessionID: session });
      }),
      stores.seen.listen(({ user, session, time, terminal, opened, runID }) => {
        if (terminal === undefined) return;
        this.#identity();
        const marks = this.#seen.get(user) ?? new Map<string, number>();
        if (!runID) marks.set(session, time);
        this.#seen.set(user, marks);
        if (opened !== undefined) this.#recordOpened(user, session, opened);
        if (user === this.user) {
          this.summaries.mark(session);
          if (!runID) {
            this.#capture("seen", session);
            this.#queue(`seen:${session}`, {
              op: "seen",
              sessionID: session,
              time,
            }, { sessionID: session });
          }
        }
      }),
      stores.tasks.listen((change) => {
        this.index.hierarchy.invalidate();
        const changedRoots = new Set<string>();
        for (const task of change.upsert) {
          const before = this.#tasks.get(task.id)?.sessions ?? [];
          for (const id of before) {
            if (!task.sessions.includes(id)) changedRoots.add(id);
          }
          for (const id of task.sessions) {
            if (!before.includes(id)) changedRoots.add(id);
          }
          this.#invalidateTasks(task.directory);
          this.#tasks.set(task.id, task);
          this.#capture("tasks", task.id);
          this.#queue(`task:${task.id}`, { op: "task.upsert", task }, {
            directory: task.directory,
            taskID: task.id,
          });
        }
        for (const id of change.remove) {
          const task = this.#tasks.get(id);
          for (const root of task?.sessions ?? []) changedRoots.add(root);
          if (task) this.#invalidateTasks(task.directory);
          this.#tasks.delete(id);
          this.#capture("tasks", id);
          this.#queue(`task:${id}`, { op: "task.remove", id }, {
            directory: task?.directory ?? "",
            taskID: id,
          });
        }
        this.states.membershipChanged(changedRoots);
      }),
      stores.templates.listen(({ templates }) => {
        this.#templates = templates;
        this.#queue("templates", { op: "templates", values: templates });
        void this.#scan();
      }),
    );
    for (const entry of index.snapshotEntries()) this.#observe(entry);
    void this.#scan();
  }
  #discoveryProject(
    directory: string,
    summary = this.summaries?.values.get(directory),
  ): void {
    const active = !!(summary?.hasSessions || summary?.locationForms ||
      summary?.dependencies) &&
      (!this.#projects.get(directory)?.inactive ||
        summary.status === "working" || summary.status === "blocked" ||
        summary.status === "dependencies" ||
        (summary.unseenCount ?? 0) > 0);
    this.discoveryProject?.(directory, active);
  }
  get user(): string {
    return typeof this.identity === "string" ? this.identity : this.identity();
  }
  approvalAttention(
    permissions: (id: string) => number,
    listen: (changed: () => void) => () => void,
  ): void {
    this.summaries.permissions(permissions);
    const changed = () => {
      this.summaries.refresh();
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
  #recordOpened(user: string, session: string, opened: boolean): void {
    const ids = this.#opened.get(user) ?? new Set<string>();
    if (opened) ids.add(session);
    else ids.delete(session);
    this.#opened.set(user, ids);
  }
  #identity(): void {
    const user = this.user;
    if (user === this.#user) return;
    this.stores.projects.materialize(user);
    this.#user = user;
    this.#projects = new Map(
      this.stores.projects.list(user).map((
        project,
      ) => [project.directory, project]),
    );
    this.projectOrder.admit(user, [
      ...this.#projects.keys(),
      ...this.#discovered,
      ...this.summaries?.values.keys() ?? [],
    ]);
    this.#generation = crypto.randomUUID();
    this.#revision = 0;
    this.#pending.clear();
    this.#entityPublication.clear();
    this.#summaryPending.clear();
    this.#settlements.clear();
    this.#settlementPending.clear();
    this.#settlementRevision = 0;
    this.#summaryRevision = 0;
    // A new generation re-baselines every client: no transition spans users.
    this.states.reset();
    if (this.programs) {
      this.programs.identityChanged(user);
      this.states.programs(this.programs.groups(user));
    }
    for (const target of this.#operation?.targets() ?? []) {
      this.#operationInput(target);
    }
    this.summaries?.refresh();
  }
  get(view?: ViewLease, leased?: ReadonlySet<string>): InboxSnapshot {
    this.#identity();
    const directory = view && this.#directory(view);
    if (view && !leased) leased = new Set();
    const taskStates = new Set(
      view ? this.#listedTasks(view) : [...this.#taskScopes.values()].flatMap((
        read,
      ) => [...this.#listedTasks(read())]),
    );
    return {
      projects: [...this.#projects.values()].sort((a, b) =>
        a.directory.localeCompare(b.directory)
      ).map((p) => ({ ...p })),
      tasks: [
        ...(view
          ? directory ? this.#projectTasks(directory, leased) : []
          : this.#tasks.values()),
      ].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)).map((
        t,
      ) => ({ ...t, sessions: [...t.sessions] })),
      seen: Object.fromEntries(
        leased
          ? [...leased].flatMap((id) => {
            const time = this.#seen.get(this.user)?.get(id);
            return time === undefined ? [] : [[id, time]];
          })
          : this.#seen.get(this.user) ?? [],
      ),
      finishes: Object.fromEntries(
        leased
          ? [...leased].flatMap((id) => {
            const time = this.#finishes.get(id);
            return time === undefined ? [] : [[id, time]];
          })
          : this.#finishes,
      ),
      // Aggregates and retained sessions share the view's revision fence.
      entities: Object.fromEntries(
        leased
          ? [
            ...[
              ...new Set([
                ...this.#entityPublication,
                ...[...taskStates].map((id) => entityKey("task", id)),
                ...[...leased].map((id) => entityKey("session", id)),
              ]),
            ].flatMap((key) => {
              const value = this.states.get(key);
              if (!value) return [];
              return [
                [
                  key,
                  value.kind === "session" && value.id === view?.selected
                    ? {
                      ...value,
                      composerLink: this.states.composerLink(value.id),
                    }
                    : value,
                ] as const,
              ];
            }),
          ]
          : [...this.states.values()].filter(([, value]) =>
            value.kind !== "task" || taskStates.has(value.id)
          ),
      ),
      pathTemplates: [...this.#templates],
      discovered: [...this.#discovered],
      summaries: Object.fromEntries(this.summaries.values),
      ...(this.#discoveryError ? { discoveryError: this.#discoveryError } : {}),
    };
  }
  async baseline(signal?: AbortSignal): Promise<InboxBaseline> {
    // Copy in bounded turns and replay only keys changed during that copy.
    // Ongoing mark traffic does not require a quiet serving isolate. Only a
    // generation replacement or bounded-capture overflow restarts assembly.
    for (;;) {
      signal?.throwIfAborted();
      if (this.#closed) throw new DOMException("Inbox closed", "AbortError");
      this.#identity();
      this.#flush();
      const generation = this.#generation;
      const assembly: InboxAssembly = { dirty: new Map(), overflow: false };
      this.#assemblies.add(assembly);
      const maps: InboxMaps = {
        entities: new Map(),

        summaries: new Map(),
        projects: new Map(),
        tasks: new Map(),
        seen: new Map(),
        finishes: new Map(),
      };
      try {
        let copied = 0;
        const copy = async <T>(
          source: Map<string, T>,
          target: Map<string, T>,
        ) => {
          for (const [id, value] of source) {
            if (assembly.overflow) return;
            target.set(id, structuredClone(value));
            if (this.snapshotRows && ++copied % this.snapshotRows === 0) {
              await new Promise((resolve) => setTimeout(resolve, 0));
              signal?.throwIfAborted();
              if (this.#closed) {
                throw new DOMException("Inbox closed", "AbortError");
              }
            }
          }
        };
        const source = this.#maps();
        await copy(source.projects, maps.projects);
        await copy(source.tasks, maps.tasks);
        await copy(source.seen, maps.seen);
        await copy(source.finishes, maps.finishes);

        await copy(source.entities, maps.entities);
        await copy(source.summaries, maps.summaries);
        this.#flush();
        if (assembly.overflow || generation !== this.#generation) continue;
        const current = this.#maps();
        for (const { kind, id } of assembly.dirty.values()) {
          const target = maps[kind] as Map<
            string,
            | ProjectRecord
            | TaskRecord
            | ProjectSummary
            | EntityState
            | number
          >;
          const value = current[kind].get(id);
          if (value === undefined) target.delete(id);
          else target.set(id, structuredClone(value));
        }
        const inbox: InboxSnapshot = {
          projects: [...maps.projects.values()].sort((a, b) =>
            a.directory.localeCompare(b.directory)
          ),
          tasks: [...maps.tasks.values()].sort((a, b) =>
            a.order - b.order || a.id.localeCompare(b.id)
          ),
          seen: Object.fromEntries(maps.seen),
          finishes: Object.fromEntries(maps.finishes),

          entities: Object.fromEntries(maps.entities),
          pathTemplates: [...this.#templates],
          discovered: [...this.#discovered],
          summaries: Object.fromEntries(maps.summaries),
          ...(this.#discoveryError
            ? { discoveryError: this.#discoveryError }
            : {}),
        };
        return {
          generation,
          revision: this.#revision,
          summaryRevision: this.#summaryRevision,
          inbox,
        };
      } finally {
        this.#assemblies.delete(assembly);
      }
    }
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
  #capture(kind: keyof InboxMaps, id: string): void {
    const key = JSON.stringify([kind, id]);
    for (const assembly of this.#assemblies) {
      if (assembly.overflow || assembly.dirty.has(key)) continue;
      const limit = this.snapshotPending ?? this.snapshotRows;
      if (limit !== undefined && assembly.dirty.size >= limit) {
        assembly.overflow = true;
        assembly.dirty.clear();
      } else assembly.dirty.set(key, { kind, id });
    }
  }
  async snapshot(
    signal?: AbortSignal,
  ): Promise<Extract<ServerFrame, { t: "inbox.snapshot" }>> {
    return { t: "inbox.snapshot", ...await this.baseline(signal) };
  }
  listen(listener: (frame: ServerFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  close(): void {
    this.#closed = true;
    this.#dependencyAbort.abort();
    this.states.close();
    this.programs?.close();
    this.projectOrder.close();
    for (const stop of this.#stops.splice(0)) stop();
    this.#listeners.clear();
    this.#publications.clear();
  }
  #queue(
    key: string,
    op: InboxOp,
    scope: Omit<InboxPublication, "value"> = {},
  ): void {
    this.#pending.set(key, { value: op, ...scope });
    this.#schedule();
  }
  #schedule(): void {
    if (this.#scheduled || this.#closed) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      if (this.#closed) return;
      this.#flush();
    });
  }
  #flush(): void {
    if (this.#summaryPending.size && !this.#closed) {
      const summaries: ProjectSummary[] = [], remove: string[] = [];
      for (const [directory, summary] of this.#summaryPending) {
        if (summary) summaries.push(summary);
        else remove.push(directory);
      }
      this.#summaryPending.clear();
      const from = this.#summaryRevision;
      this.#summaryRevision += summaries.length + remove.length;
      const frame: ServerFrame = {
        t: "inbox.summaries",
        generation: this.#generation,
        from,
        revision: this.#summaryRevision,
        summaries,
        ...(remove.length ? { remove } : {}),
      };
      for (const listener of this.#listeners) listener(structuredClone(frame));
    }
    if (this.#closed) return;
    if (!this.#pending.size) {
      this.#flushSettlements();
      return;
    }
    const changes = [...this.#pending.values()],
      ops = changes.map((change) => change.value);
    this.#pending.clear();
    const from = this.#revision;
    this.#revision += ops.length;
    const frame: ServerFrame = {
      t: "inbox.patch",
      generation: this.#generation,
      from,
      revision: this.#revision,
      ops,
    };
    for (const listener of this.#listeners) listener(structuredClone(frame));
    for (const listener of this.#publications) listener(changes);
    this.#flushSettlements();
  }
  #flushSettlements(): void {
    if (!this.#settlementPending.size || this.#closed) return;
    const frame: ServerFrame = {
      t: "inbox.settlement",
      generation: this.#generation,
      revision: ++this.#settlementRevision,
      values: [...this.#settlementPending].map(([sessionID, value]) => ({
        sessionID,
        value,
      })),
    };
    this.#settlementPending.clear();
    for (const listener of this.#listeners) listener(structuredClone(frame));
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
  #admitCatalogFinishes(entries: readonly IndexMetadata[]): void {
    const finishes = new Map<string, number>();
    for (const entry of entries) {
      const terminal = this.#newFinish(entry);
      if (terminal !== undefined && terminal > (finishes.get(entry.id) ?? 0)) {
        finishes.set(entry.id, terminal);
      }
    }
    if (!finishes.size) return;
    const store = this.stores.finishes;
    try {
      store.db.write((tx) => {
        // Expose the committed packet before calling any per-key listener.
        store.db.afterCommit(tx, () => {
          for (const [id, terminal] of finishes) {
            this.#finishes.set(
              id,
              Math.max(terminal, this.#finishes.get(id) ?? 0),
            );
          }
        });
        for (const [id, terminal] of finishes) store.observe(id, terminal, tx);
      });
    } catch (error) {
      if (!(error instanceof StorageFailure)) throw error;
      // Leave tokens unchanged. The normal row observer reports the failure
      // after installing the row, which storage recovery can then replay.
    }
  }
  #observe(
    entry: IndexMetadata,
    previous?: IndexMetadata,
    tx?: StoreWrite,
  ): void {
    const s = this.stores;
    this.#bindLegacyTerminal(entry, tx);
    const terminal = this.#newFinish(entry);
    if (terminal !== undefined) s.finishes.observe(entry.id, terminal, tx);
    const supervision = this.states.session(
      entry,
      this.#seenTerminal(entry.id, this.user),
      this.#finishes.get(entry.id),
    );
    if (
      previous && this.supervision.newAttention(entry, previous, supervision)
    ) {
      const id = this.index.hierarchy.node(entry.id)?.taskID;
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
    // Joined writes have not published their policy changes yet. Revalidate
    // against that transaction's current rows, using the same activity owner.
    const leaf = this.summaries.sessionLeaf(entry);
    const context = this.summaries.context(leaf);
    // A clone's old root policy remains stored for a later split. Its activity
    // already lifts the group's presentation via the shared entity rollup.
    if (context && this.summaries.identity.grouped(leaf)) return;
    for (const project of tx ? s.projects.policies() : this.#policies) {
      if (
        !entry.deleted &&
        (project.directory === leaf || project.directory === context ||
          project.directory === entry.directory) &&
        project.inactive &&
        (active || this.#unseen(entry.id, project.user))
      ) {
        s.projects.reactivate(project.user, project.directory, tx);
      }
    }
  }
  #bindLegacyTerminal(entry: IndexMetadata, tx?: StoreWrite): void {
    const evidence = entry.activity, proof = evidence?.legacyAcknowledgement;
    if (
      entry.deleted || !proof || evidence?.terminalOrigin !== "historical" ||
      proof.terminal !== evidence.terminal || proof.runID !== evidence.runID
    ) return;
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
  activate(directory: string, tx?: StoreWrite): void {
    const project = this.stores.projects.find(this.user, directory);
    if (!project) this.stores.projects.add(this.user, directory, tx);
    else if (project.inactive) {
      this.stores.projects.inactive(this.user, directory, false, tx);
    }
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
    this.#queue("discovery", {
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
    entries: readonly { session: string; terminal: number; runID?: string }[],
  ): Promise<void> {
    await ctx.sessionDirectories(
      entries.flatMap(({ session }) =>
        this.index.getMetadata(session)?.deleted ? [] : [session]
      ),
    );
    if (
      entries.some(({ session, terminal, runID }) =>
        terminal > (this.#finishes.get(session) ?? 0) ||
        (!!runID && terminal <= 0)
      )
    ) throw new HarnessError("params", "Terminal token was not published");
  }

  #acknowledge(
    entries: readonly { session: string; terminal: number; runID?: string }[],
    tx: StoreWrite,
  ): number[] {
    return this.stores.seen.acknowledgeMany(this.user, entries, tx);
  }

  async #taskDestination(
    ctx: RpcContext,
    id: string,
  ): Promise<TaskDestination | null> {
    const hierarchy = this.index.hierarchy;
    const { identities } = ctx.sessionReads;
    const signal = ctx.execution?.signal ?? ctx.request?.signal;
    const deleted = !!this.index.getMetadata(id)?.deleted;
    const current = hierarchy.node(id);
    if (!deleted && current?.ancestry !== "complete") {
      const ready = identities([id], signal).then((rows) =>
        hierarchy.prepare(
          rows,
          identities,
          signal,
        )
      );
      await (ctx.execution?.wait?.(ready) ?? ready);
    }
    signal?.throwIfAborted();
    return this.#publishedTaskDestination(id);
  }

  #publishedTaskDestination(id: string): TaskDestination | null {
    const hierarchy = this.index.hierarchy;
    const node = hierarchy.node(id), directory = hierarchy.directory(id);
    if (!node || !directory) return null;
    const task = node.taskID ? this.#tasks.get(node.taskID) : undefined;
    return {
      directory,
      hierarchy: node,
      ...(task ? { task } : {}),
      ...(this.index.getMetadata(id)?.deleted ? { deleted: true } : {}),
    };
  }

  #checkTaskRoot(
    root: string,
    directory: string,
    sessionID = root,
    id?: string,
  ): void {
    const hierarchy = this.index.hierarchy;
    const node = hierarchy.node(sessionID);
    if (
      node?.rootID !== root || (node.taskID && node.taskID !== id) ||
      this.index.getMetadata(sessionID)?.deleted ||
      this.index.getMetadata(root)?.deleted
    ) {
      throw new HarnessError(
        "params",
        "Task membership changed or is unavailable",
      );
    }
    const source = hierarchy.directory(root);
    if (
      !source ||
      hierarchy.repository(source) !== hierarchy.repository(directory)
    ) {
      throw new HarnessError("params", "Session belongs to another project");
    }
  }

  #taskMembershipEdit(id: string): () => TaskRecord {
    const tasks = this.stores.tasks, before = tasks.get(id);
    const unavailable = () =>
      new HarnessError("params", "The task closed before membership was saved");
    if (before.closed) throw unavailable();
    return () => {
      const task = tasks.get(id);
      if (task.closed || task.closeRevision !== before.closeRevision) {
        throw unavailable();
      }
      return task;
    };
  }

  register(rpc: RpcRegistry): void {
    this.#createTaskSession.register(
      rpc,
      (directory, tx) => this.activate(directory, tx),
    );
    const s = this.stores, user = () => this.user;
    const added = (ctx: RpcContext, session: ContentSession) => {
      const run = (tx: StoreWrite) => {
        this.activate(session.directory, tx);
        return {
          ...s.projects.get(user(), session.directory),
          sessionID: session.id,
        };
      };
      return ctx.execution
        ? ctx.execution.local(run, projectSessionReceipt.encode)
        : ctx.store.write(run);
    };
    const strings = (p: Record<string, unknown>, name: string): string[] => {
      const values = p[name];
      if (
        !Array.isArray(values) ||
        values.some((v) => typeof v !== "string" || !v.length) ||
        new Set(values).size !== values.length
      ) throw new HarnessError("params", `Expected unique ${name} strings`);
      return values as string[];
    };
    const sessions = (p: Record<string, unknown>) => {
      const values = strings(p, "sessions");
      if (!values.every(isSessionID)) {
        throw new HarnessError("params", "Expected qualified session IDs");
      }
      return values;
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
      handler: () => s.projects.list(user()),
    });
    const savedOrder = () => ({ revision: this.projectOrder.revision });
    this.programs?.register(rpc, user, () => this.projectOrder.revision);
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
        ...nativeExecution(
          (directory: string) => ({ directory }),
          projectSessionReceipt,
        ),
        checkpoint: (receipt) =>
          receipt.kind === createdReceipt.kind
            ? createdReceipt.validate(receipt)
            : projectSessionReceipt.validate(receipt),
        recover: (ctx, record, execution) => {
          if (record.receipt_kind === projectSessionReceipt.kind) {
            const value = projectSessionReceipt.restore(record);
            requireSessionSource(receiptTarget(ctx, record), value.sessionID);
            return Promise.resolve({
              state: "complete",
              result: value,
            });
          }
          if (record.receipt_kind === createdReceipt.kind) {
            const value = createdReceipt.restore(record);
            requireSessionSource(
              receiptTarget(ctx, record),
              value.id,
              value.parentID,
            );
            return Promise.resolve({
              state: "complete",
              result: added(
                { ...ctx, execution },
                value,
              ),
            });
          }
          return Promise.resolve({
            state: "pending",
            progress: { phase: "reconciling", code: "checking-outcome" },
          });
        },
      },
      params: (p) => projectPath(text(p, "directory")!),
      handler: async (ctx, directory) => {
        const target = ctx.preparePlacedTarget
          ? await ctx.preparePlacedTarget({ directory }, ctx.execution)
          : ctx.placedTarget({ directory }, ctx.execution);
        if (!(await Deno.stat(directory)).isDirectory) {
          throw new HarnessError("params", "Expected a project directory");
        }
        // The existing Add project entry creates its initial session; empty
        // directory-only tracking is no longer a product operation.
        const session = await nativeEffect(
          ctx,
          (operation) =>
            target.harness.core.createSession({ directory }, operation).then((
              value,
            ) => admitCreated(target, value)),
          createdReceipt,
        );
        return added(ctx, session);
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
          if (!s.projects.find(user(), p.directory)) {
            s.projects.discover(p.directory, tx);
            s.projects.materialize(user(), tx);
          }
          s.projects.inactive(user(), p.directory, p.inactive, tx);
          for (const entry of this.index.values()) {
            const leaf = this.summaries.sessionLeaf(entry);
            if (
              entry.directory === p.directory || leaf === p.directory ||
              this.summaries.context(leaf) === p.directory
            ) {
              this.#observe(entry, undefined, tx);
            }
          }
          return s.projects.get(user(), p.directory);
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
    rpc.register("tasks.list", {
      execution: readExecution((directory: string | undefined) => ({
        directory,
      })),
      params: (p) =>
        p.directory === undefined
          ? undefined
          : projectPath(text(p, "directory")!),
      handler: (ctx, directory) => {
        const selected = ctx.request?.view?.();
        const project = directory ?? (selected && this.#directory(selected));
        return ctx.request && !project ? [] : s.tasks.list(project);
      },
    });
    rpc.register("tasks.destination", {
      execution: readExecution((id: string) => ({ sessionID: id })),
      params: (p) => sessionID(p)!,
      handler: (ctx, id) => this.#taskDestination(ctx, id),
    });
    rpc.register("tasks.select", {
      execution: readExecution((p: { id: string }) => ({ resource: p.id })),
      params: (p) => ({
        id: text(p, "id")!,
        preferred: sessionID(p, "preferred", true),
      }),
      handler: async (ctx, { id, preferred }) => {
        const attempted = new Set<string>();
        for (;;) {
          const task = this.#tasks.get(id);
          if (!task || task.closed) return null;
          const keys = new Set([
            preferred,
            task.reopenSession,
            ...task.sessions,
          ]);
          let pending: string | undefined;
          for (const key of keys) {
            if (!key) continue;
            const destination = this.#publishedTaskDestination(key);
            const member = destination?.hierarchy.membership;
            if (
              destination && member?.kind === "assigned" &&
              member.taskID === id &&
              (key === preferred || key === task.reopenSession ||
                isAssignedTaskRoot(destination.hierarchy, key, id))
            ) {
              return { task, sessionID: key, destination };
            }
            if (
              !attempted.has(key) && !destination?.deleted &&
              destination?.hierarchy.ancestry !== "complete"
            ) {
              pending = key;
              break;
            }
          }
          if (!pending) return { task };
          attempted.add(pending);
          // Identity reads can race a membership write. Re-read the current
          // task and its ordered members after each await, never a stale pair.
          await this.#taskDestination(ctx, pending);
        }
      },
    });
    rpc.register("tasks.open", {
      execution: localExecution(
        (p: { id: string }) => ({ resource: p.id }),
        taskReceipt,
      ),
      params(p) {
        if (
          !Number.isSafeInteger(p.closeRevision) || Number(p.closeRevision) < 0
        ) {
          throw new HarnessError("params", "Expected task close revision");
        }
        return {
          id: text(p, "id")!,
          sessionID: sessionID(p)!,
          closeRevision: Number(p.closeRevision),
          explicit: p.explicit === true,
        };
      },
      handler: (ctx, p) =>
        localWrite(ctx, (tx) => {
          if (this.index.hierarchy.node(p.sessionID)?.taskID !== p.id) {
            throw new HarnessError("params", "Session is not in this task");
          }
          const task = s.tasks.reopen(p.id, p.closeRevision, p.sessionID, tx);
          if (p.explicit && !this.index.getMetadata(p.sessionID)?.deleted) {
            s.seen.setOpened(user(), p.sessionID, true, tx);
          }
          return task;
        }, taskReceipt),
    });
    rpc.register("tasks.create", {
      execution: preparedLocalExecution(
        (p: { directory: string }) => ({ directory: p.directory }),
        taskReceipt,
      ),
      params: (p) => ({
        directory: projectPath(text(p, "directory")!),
        name: text(p, "name")!,
        sessions: p.sessions === undefined ? [] : sessions(p),
      }),
      handler: async (ctx, p) => {
        for (const id of p.sessions) await this.#taskDestination(ctx, id);
        return localWrite(
          ctx,
          (tx) => {
            for (const id of p.sessions) this.#checkTaskRoot(id, p.directory);
            return s.tasks.create(p.directory, p.name, p.sessions, tx);
          },
          taskReceipt,
        );
      },
    });
    rpc.register("tasks.promote", {
      execution: preparedLocalExecution(
        (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
        taskReceipt,
      ),
      params: (p) => ({
        sessionID: sessionID(p)!,
        name: text(p, "name", true),
      }),
      handler: async (ctx, p) => {
        const target = await this.#taskDestination(ctx, p.sessionID);
        const member = target?.hierarchy.membership;
        if (!member || member.kind === "pending" || target?.deleted) {
          throw new HarnessError("params", "Session ancestry is unavailable");
        }
        if (member.kind === "assigned") {
          return localWrite(ctx, () => s.tasks.get(member.taskID), taskReceipt);
        }
        const root = member.rootID;
        const directory = this.index.hierarchy.directory(root)!;
        const name = p.name ?? this.index.getMetadata(root)?.title ??
          (await ctx.sessionReads.getSession(root, ctx.execution?.signal))
            .title;
        return localWrite(ctx, (tx) => {
          const current = this.index.hierarchy.node(p.sessionID)?.membership;
          if (current?.kind === "assigned") return s.tasks.get(current.taskID);
          if (current?.kind !== "unassigned" || current.rootID !== root) {
            throw new HarnessError("params", "Task membership changed");
          }
          return s.tasks.create(directory, name, [root], tx);
        }, taskReceipt);
      },
    });
    rpc.register("tasks.rename", {
      execution: localExecution(
        (p: { id: string }) => ({ resource: p.id }),
        taskReceipt,
      ),
      params: (p) => ({ id: text(p, "id")!, name: text(p, "name")! }),
      handler: (ctx, p) =>
        localWrite(ctx, (tx) => s.tasks.rename(p.id, p.name, tx), taskReceipt),
    });
    rpc.register("tasks.reorder", {
      execution: localExecution(
        (p: { directory: string }) => ({ directory: p.directory }),
        tasksReceipt,
      ),
      params: (p) => ({
        directory: projectPath(text(p, "directory")!),
        ids: strings(p, "ids"),
      }),
      handler: (ctx, p) =>
        localWrite(
          ctx,
          (tx) => s.tasks.reorder(p.directory, p.ids, tx),
          tasksReceipt,
        ),
    });
    rpc.register("tasks.close", {
      execution: localResultExecution(
        (id: string) => ({ resource: id }),
        closedReceipt,
        () => null,
      ),
      params: (p) => text(p, "id")!,
      handler: (ctx, id) => {
        localWrite(ctx, (tx) => {
          const owner = user();
          const opened = this.#opened.get(owner);
          if (opened?.size) {
            for (const member of this.index.hierarchy.members(id)) {
              if (opened.has(member)) {
                s.seen.setOpened(owner, member, false, tx);
              }
            }
          }
          s.tasks.close(id, tx);
          return { taskID: id, closed: true as const };
        }, closedReceipt);
        return null;
      },
    });
    const member = (p: Record<string, unknown>) => ({
      id: text(p, "id")!,
      sessionID: sessionID(p)!,
    });
    rpc.register("tasks.addSession", {
      execution: {
        ...preparedLocalExecution(
          (p: { sessionID: string; id: string }) => ({
            sessionID: p.sessionID,
            resource: p.id,
          }),
          taskReceipt,
        ),
        ordering: "target",
      },
      params: member,
      handler: async (ctx, p) => {
        const current = this.#taskMembershipEdit(p.id);
        const target = await this.#taskDestination(ctx, p.sessionID);
        const root = target?.hierarchy.rootID;
        if (!root || target.deleted) {
          throw new HarnessError(
            "params",
            "Session ancestry is unavailable",
          );
        }
        return localWrite(ctx, (tx) => {
          this.#checkTaskRoot(root, current().directory, p.sessionID, p.id);
          return s.tasks.addSession(p.id, root, tx);
        }, taskReceipt);
      },
    });
    rpc.register("tasks.removeSession", {
      execution: {
        ...localExecution(
          (p: { sessionID: string; id: string }) => ({
            sessionID: p.sessionID,
            resource: p.id,
          }),
          taskReceipt,
        ),
        ordering: "target",
      },
      params: member,
      handler: (ctx, p) =>
        localWrite(
          ctx,
          (tx) => s.tasks.removeSession(p.id, p.sessionID, tx),
          taskReceipt,
        ),
    });
    type Move = import("@otk/protocol").RpcParams<"tasks.moveSession">;
    rpc.register("tasks.moveSession", {
      execution: {
        ...preparedLocalExecution(
          (p: Move) => ({ sessionID: p.sessionID, resource: p.id }),
          movedTaskReceipt,
        ),
        ordering: "target",
      },
      params(p): Move {
        const target = object(p.destination);
        const kind = target.kind;
        if (kind !== "task" && kind !== "discovered" && kind !== "new") {
          throw new HarnessError("params", "Expected a task destination");
        }
        return {
          ...member(p),
          destination: kind === "task"
            ? { kind, id: text(target, "id")! }
            : kind === "new"
            ? { kind, name: text(target, "name")! }
            : { kind },
        };
      },
      handler: async (ctx, { id, sessionID, destination }) => {
        const source = this.#taskMembershipEdit(id);
        const target = destination.kind === "task"
          ? this.#taskMembershipEdit(destination.id)
          : undefined;
        await this.#taskDestination(ctx, sessionID);
        return localWrite(ctx, (tx) => {
          const from = source(), to = target?.();
          if (s.tasks.owner(sessionID) !== id) {
            throw new HarnessError("params", "Task membership changed");
          }
          this.#checkTaskRoot(
            sessionID,
            to?.directory ?? from.directory,
            sessionID,
            id,
          );
          if (to?.id === id) return from;
          s.tasks.removeSession(id, sessionID, tx);
          if (to) return s.tasks.addSession(to.id, sessionID, tx);
          if (destination.kind === "new") {
            return s.tasks.create(
              from.directory,
              destination.name,
              [sessionID],
              tx,
            );
          }
          return null;
        }, movedTaskReceipt);
      },
    });
    rpc.register("tasks.sessions", {
      execution: {
        ...preparedLocalExecution(
          (p: { id: string }) => ({ resource: p.id }),
          taskReceipt,
        ),
        ordering: "target",
      },
      params: (p) => ({ id: text(p, "id")!, sessions: sessions(p) }),
      handler: async (ctx, p) => {
        const current = this.#taskMembershipEdit(p.id);
        for (const id of p.sessions) await this.#taskDestination(ctx, id);
        return localWrite(ctx, (tx) => {
          const task = current();
          for (const id of p.sessions) {
            this.#checkTaskRoot(id, task.directory, id, p.id);
          }
          return s.tasks.sessions(p.id, p.sessions, tx);
        }, taskReceipt);
      },
    });
    rpc.register("sessions.seen", {
      execution: preparedLocalExecution(
        (p: { sessionID: string; terminal: number }) => ({
          sessionID: p.sessionID,
        }),
        seenReceipt,
      ),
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
        // The request captures the exact published run before validation can
        // suspend. A replay for a successor, guessed key, or stale view can
        // never turn into an acknowledgement of the current execution.
        const value = this.states.get(entityKey("session", id));
        const matching = value?.terminal === terminal && value?.runID === runID;
        const entries = (runID || value?.runID) && !matching
          ? []
          : [{ session: id, terminal, runID }];
        if (!entries.length) await ctx.sessionDirectory(id);
        await this.#validateAcknowledgement(ctx, entries);
        return localWrite(
          ctx,
          (tx) => this.#acknowledge(entries, tx)[0] ?? 0,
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
        return { sessionID: sessionID(p)!, opened: p.opened };
      },
      handler: async (ctx, { sessionID, opened }) => {
        await ctx.sessionDirectory(sessionID);
        return localWrite(ctx, (tx) => {
          s.seen.setOpened(user(), sessionID, opened, tx);
          return opened;
        }, openedReceipt);
      },
    });
    rpc.register("sessions.acknowledge", {
      execution: preparedLocalExecution(
        (p: AcknowledgeScope) =>
          p.scope === "helpers"
            ? { resource: p.task }
            : { sessionID: p.sessionID },
        acknowledgeReceipt,
      ),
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
        if (p.scope === "subtree") await ctx.sessionDirectory(p.sessionID);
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
        const entries = sessions.map(({ sessionID, terminal, runID }) => ({
          session: sessionID,
          terminal,
          runID,
        }));
        await this.#validateAcknowledgement(ctx, entries);
        return localWrite(ctx, (tx) => {
          this.#acknowledge(entries, tx);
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
