// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AcknowledgeScope,
  entityKey,
  entityRequiresVisibility,
  entityRetainsTranscript,
  entityRetainsVisibility,
  type EntityState,
  errorMessage,
  type HydrationAttentionFrame,
  type HydrationCheckParams,
  type HydrationCheckResult,
  type HydrationHeadAncestors,
  HydrationParamsError,
  type HydrationRow,
  type HydrationScope,
  type InboxBaseline,
  type InboxSnapshot,
  inboxSnapshotRecord,
  type IndexEntry,
  type IndexMetadata,
  isCancellation,
  type OpenedEcho,
  parseHydrationCheck,
  type ProgramsFrame,
  type ProjectMove,
  type ProjectOrderFrame,
  type ProjectRecord,
  type ServerFrame,
  taskEntityID,
  type TaskOpenWitness,
  type TaskRecord,
  type ViewLease,
} from "@otk/protocol";
import {
  applyStartupChunks,
  HarnessError,
  type ProjectSeed,
  runServingTurn,
  type SessionIdentity,
} from "@otk/harness";
import type {
  Checkouts,
  Finishes,
  ProgramStore,
  Projects,
  ProjectTemplates,
  Seen,
  StoreWrite,
  Tasks,
  WriterLane,
} from "@otk/store";
import { ProjectOrderStore, StorageFailure, storageProblem } from "@otk/store";
import type { IndexStore } from "../index/store.ts";
import {
  ProjectSummaries,
  publishProjectSlices,
} from "../index/project-summaries.ts";
import { SessionSupervision } from "../index/supervision.ts";
import { EntityStates } from "../index/entity-states.ts";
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
import {
  prepareProjectOrderEvidence,
  type ProjectOrderAdmissionOrder,
} from "./project-order-admission.ts";
import { ProjectPrograms } from "./programs.ts";
import type {
  ApplicationWrite,
  ProjectOrderChanges,
} from "../storage/durable-commands.ts";
import type { InboxObserverCommands } from "../storage/inbox-observer-commands.ts";
import { projectProgramAcks } from "../storage/program-acks.ts";
import { inboxWriterRejection } from "../storage/inbox-acks.ts";
import { ExecutionFailure } from "../requests/failures.ts";
import { beginSeedSlice } from "../startup-phases.ts";
import type { ProgramContainerRuntime } from "./program-container-runtime.ts";
import type { FrameSource } from "../ws/connections.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import { pathTemplate, projectPath, scanProjects } from "./project-scan.ts";
import {
  localExecution,
  localResultExecution,
  localWrite,
  nativeEffect,
  nativeExecution,
  preparedLocalExecution,
  readExecution,
} from "../requests/policies.ts";
import {
  acknowledgeReceipt,
  openedReceipt,
  orderMoveReceipt,
  projectReceipt,
  projectSessionReceipt,
  seenReceipt,
  templatesReceipt,
  visitReceipt,
} from "./inbox-receipts.ts";
import { receiptTarget } from "./placed-target.ts";
import { hydrateInboxViewMetadata, openInboxView } from "./inbox-view.ts";
import { type InboxMaps, InboxPublisher } from "./inbox-publication.ts";
import { prepareTaskHierarchy, registerInboxTasks } from "./inbox-tasks.ts";
import {
  acknowledgeSessions,
  type OpenedWrite,
  type SeenEntry,
  writeSessionOpened,
} from "./inbox-seen-writes.ts";
import { InboxHydrationIndex } from "./inbox-hydration-index.ts";
import type { RequestAttention } from "./request-attention.ts";
import {
  coveragePlan,
  type HydrationCoveragePlan,
  type HydrationCoverageQuery,
  type HydrationCoverageSources,
  InboxHydrationCoverage,
  type NativeHydrationScope,
} from "./inbox-hydration-coverage.ts";
import {
  type HydrationAuthority,
  hydrationGroupKey,
  type HydrationRebuildSchedule,
  type HydrationRecord,
  type HydrationRecordKey,
  hydrationWireRow,
  InboxHydration,
} from "./inbox-hydration.ts";
import { taskCreate } from "./task-create.ts";
import {
  acknowledgedCreatedSession,
  placeCreatedTask,
  requireCreatedTaskMatch,
} from "./created-session-commands.ts";
import {
  admitCreated,
  createdReceipt,
  requireSessionSource,
} from "./session-receipts.ts";
import type { ContentSession } from "@otk/protocol";
import { SigningFeature } from "./signing.ts";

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
  order?: ProjectOrderStore;
  tasks: Tasks;
  seen: Seen;
  finishes: Finishes;
  templates: ProjectTemplates;
  checkouts?: Checkouts;
  programs?: ProgramStore;
  signing?: SigningHolder;
  signingPeers?: SigningPeers;
}
export interface InboxDurable {
  execute<
    C extends {
      [K in keyof ApplicationWrite]: {
        name: K;
        input: ApplicationWrite[K]["input"];
      };
    }[keyof ApplicationWrite],
  >(
    command: C,
    lane?: WriterLane,
  ): Promise<{ value: ApplicationWrite[C["name"]]["result"] }>;
  diagnostic(error: unknown): void;
}
type RankFailure = { error: unknown };
type RankWaiter = (failure?: RankFailure) => void;

/** A received operation's target: its session, or its project directory. */
interface OperationTarget {
  kind: "session" | "directory";
  id: string;
}

const hydrationRoster = hydrationGroupKey({ kind: "programsAndProjects" });
type HydrationDisplaySlot = NonNullable<
  Extract<HydrationRow, { kind: "project" }>["value"]["displaySlot"]
>;
const finishLeaf = "0".repeat(64);

type InboxAttention = Pick<
  RequestAttention,
  "pendingIDs" | "sessionForms" | "attentionOf"
>;

/** Fixed-width lexical key for source order, including signed numbers. */
function hydrationOrder(value: number): string {
  const bytes = new DataView(new ArrayBuffer(8));
  bytes.setFloat64(0, value === 0 ? 0 : value);
  const bits = bytes.getBigInt64(0);
  return (bits < 0n ? BigInt.asUintN(64, ~bits) : bits + (1n << 63n))
    .toString(16).padStart(16, "0");
}

function scheduleHydration(step: () => void): () => void {
  const turn = new AbortController();
  void runServingTurn(step, turn.signal).catch((error) => {
    if (!turn.signal.aborted) throw error;
  });
  return () => turn.abort();
}

function hydrationParamsError(error: unknown): never {
  if (error instanceof HydrationParamsError) {
    throw new HarnessError("params", error.message);
  }
  throw error;
}

/** Application-owned metadata only; the index remains the sole session owner. */
export class InboxFeature implements FrameSource {
  readonly taskCreation: ReturnType<typeof taskCreate>;
  #hydration?: InboxHydration;
  #hydrationCoverage?: InboxHydrationCoverage;
  #coverageSources?: HydrationCoverageSources;
  #hydrationPrograms?: ProgramsFrame;
  #hydrationOrderFrame?: ProjectOrderFrame;
  #hydrationSlots = new Map<string, HydrationDisplaySlot>();
  #hydrationInventoryComplete?: () => boolean;
  #requestAttention?: InboxAttention;
  #attentionFinishes?: InboxHydrationIndex;
  openHydration?: NonNullable<FrameSource["openHydration"]>;

  configureHydration({
    inventoryComplete,
    coverage,
    attention,
    schedule = scheduleHydration,
  }: {
    inventoryComplete: () => boolean;
    coverage?: {
      sources: HydrationCoverageSources;
      scheduleBackground: NonNullable<RpcContext["scheduleBackground"]>;
    };
    attention?: InboxAttention;
    schedule?: HydrationRebuildSchedule;
  }): void {
    if (this.#closed) {
      coverage?.sources.close();
      return;
    }
    this.#hydration?.close();
    this.#hydrationCoverage?.close();
    this.#coverageSources?.close();
    this.#coverageSources = coverage?.sources;
    this.#hydrationCoverage = coverage && new InboxHydrationCoverage(
      (scope) => this.#coveragePlan(scope, coverage.sources),
      schedule,
      this.snapshotRows ?? 128,
      coverage.scheduleBackground,
    );
    this.#hydrationInventoryComplete = inventoryComplete;
    this.#requestAttention = attention;
    if (!this.#attentionFinishes) {
      const finishes = this.#attentionFinishes = new InboxHydrationIndex();
      for (const [id, time] of this.#finishes) {
        finishes.set(hydrationOrder(time) + id, finishLeaf);
      }
    }
    this.#syncHydrationPrograms();
    this.#hydration = new InboxHydration({
      rows: () => this.#hydrationRows(),
      record: (key) => this.#hydrationRecord(key),
      authority: (scope) => this.#hydrationAuthority(scope),
      demand: (scope) => {
        if (scope.kind === "taskSessions" || scope.kind === "recentSessions") {
          return this.#hydrationCoverage?.demand(scope);
        }
      },
      cut: () => this.#hydrationCut(),
      schedule,
      sliceRows: this.snapshotRows ?? 128,
    });
    this.openHydration = (view) => this.#openHydration(view);
  }

  async checkHydration(
    params: HydrationCheckParams,
    signal?: AbortSignal,
    indexRevision?: () => number,
  ): Promise<HydrationCheckResult> {
    signal?.throwIfAborted();
    if (!this.#closed) {
      if (this.durable) await this.ready();
      else this.#identity();
    }
    try {
      return await this.#hydration?.check(
        params,
        signal,
        {
          cut: indexRevision && (() => this.#hydrationCut(indexRevision)),
          defer: true,
        },
      ) ?? {
        results: params.scopes.map(({ scope }) => ({
          scope,
          kind: "unconfirmed",
        })),
      };
    } catch (error) {
      hydrationParamsError(error);
    }
  }

  #hydrationCut(indexRevision?: () => number) {
    return {
      ...this.#hydrationHeadCut(indexRevision),
      summary: this.#publication.summaryRevision,
    };
  }

  #hydrationHeadCut(indexRevision = () => this.index.rev) {
    return {
      inbox: this.#publication.version(),
      indexRevision: indexRevision(),
    };
  }

  /** Capture only the admitted hierarchy and roster, not the transcript body. */
  headAncestors(
    id: string,
    indexRevision?: () => number,
  ): HydrationHeadAncestors {
    const asOf = this.#hydrationHeadCut(indexRevision);
    if (this.#closed) return { asOf };
    const node = this.index.hierarchy.node(id);
    if (!node) return { asOf };
    const project = this.#headRow("project", node.projectDirectory);
    const programID = project?.value.membership?.program;
    const program = programID !== undefined
      ? this.#headRow("program", programID)
      : project && this.#hydrationPrograms &&
          this.#hydrationSlots.has(project.id)
      ? null
      : undefined;
    const member = node.membership;
    const task = member?.kind === "assigned"
      ? this.#headRow("task", member.taskID)
      : member?.kind === "unassigned"
      ? null
      : undefined;
    return {
      asOf,
      ...(program !== undefined ? { program } : {}),
      ...(project ? { project } : {}),
      ...(task !== undefined ? { task } : {}),
    };
  }

  #headRow<K extends "program" | "project" | "task">(
    kind: K,
    id: string,
  ): Extract<HydrationRow, { kind: K }> | undefined {
    const record = this.#hydrationRecord({ kind, id });
    // The record projection above dispatches on the same key kind.
    return record &&
      hydrationWireRow(record) as Extract<HydrationRow, { kind: K }>;
  }

  /** A cold head may beat view preparation. Borrow the same keyed Inbox
   * hydration for missing family identities, without reading session bodies. */
  async prepareHeadAncestors(id: string, signal?: AbortSignal): Promise<void> {
    if (this.#closed || !this.hydrate) return;
    const keys = new Set([id]);
    const missing = new Set<string>();
    for (const key of keys) {
      const identity = this.index.hierarchy.identity(key);
      if (!identity) missing.add(key);
      else if (identity.parentID) keys.add(identity.parentID);
    }
    if (!missing.size) return;
    try {
      await this.hydrate([...missing], signal);
    } catch (cause) {
      // The body has its own authority. An unavailable metadata owner cannot
      // turn that body into a failure or turn missing evidence into absence.
      signal?.throwIfAborted();
      if (!isCancellation(cause)) {
        console.error("Inbox head ancestry hydration failed", cause);
      }
    }
  }

  #attention(watermark: number | undefined): HydrationAttentionFrame {
    const attention = this.#requestAttention;
    if (!attention) return { t: "hydration.attention", sessions: [] };
    const forms = Map.groupBy(attention.sessionForms(), (row) => row.sessionID);
    const candidates = new Set(attention.pendingIDs());
    for (const id of forms.keys()) candidates.add(id);
    if (watermark !== undefined && this.#attentionFinishes) {
      const finishes = this.#attentionFinishes;
      // The first key of the next millisecond excludes all ties at the browser mark.
      const start = finishes.rank(hydrationOrder(watermark + 1));
      for (const key of finishes.keys(start, finishes.size - start)) {
        candidates.add(key.slice(16));
      }
    }
    const sessions: HydrationAttentionFrame["sessions"] = [];
    for (const sessionID of candidates) {
      const kinds = attention.attentionOf(
        sessionID,
        watermark,
        forms.get(sessionID) ?? [],
      );
      if (kinds.length) sessions.push({ sessionID, kinds });
    }
    sessions.sort((a, b) =>
      a.sessionID < b.sessionID ? -1 : a.sessionID > b.sessionID ? 1 : 0
    );
    return { t: "hydration.attention", sessions };
  }

  #openHydration(view: () => ViewLease): FrameSource {
    let initial = true;
    return {
      keys: (lease) => this.#viewKeys(lease, false),
      initialFrame: () => {
        initial = false;
        return this.#attention(view().attentionWatermark);
      },
      prepareView: (signal) => {
        const lease = view();
        return hydrateInboxViewMetadata(lease, {
          index: this.index,
          hydrate: this.hydrate &&
            ((ids, signal, selected) => this.hydrate!(ids, signal, selected)),
          labels: [...lease.historyNeighbors ?? [], ...lease.references ?? []],
        }, signal);
      },
      listen: (listener) =>
        this.listen((frame) => {
          if (!initial) listener(frame);
        }),
    };
  }

  #hydrationAuthority(scope: HydrationScope): HydrationAuthority {
    // Production native scopes have an independent, pinned coverage proof.
    // The optional standalone composition retains its supplied authority gate.
    if (!this.#hydrationCoverage && !this.#hydrationInventoryComplete?.()) {
      return "unconfirmed";
    }
    if (scope.kind === "taskSessions") {
      return this.#tasks.has(scope.task) ? "current" : "gone";
    }
    const discoveryIncomplete = this.#discoveryPending ||
      !!this.#discoveryError;
    if (scope.kind === "programsAndProjects") {
      return discoveryIncomplete || !this.#hydrationInventoryComplete?.()
        ? "unconfirmed"
        : "current";
    }
    if (
      this.summaries.values.has(scope.project) ||
      this.#projects.has(scope.project) &&
        this.summaries.leaf(scope.project) === scope.project
    ) return "current";
    return discoveryIncomplete || !this.#hydrationInventoryComplete?.()
      ? "unconfirmed"
      : "gone";
  }

  #coveragePlan(
    scope: NativeHydrationScope,
    sources: HydrationCoverageSources,
  ): HydrationCoveragePlan | undefined {
    const queries: HydrationCoverageQuery[] = [];
    if (scope.kind === "taskSessions") {
      const task = this.#tasks.get(scope.task);
      for (const root of [...new Set(task?.sessions ?? [])].sort()) {
        const source = sources.session(root);
        if (!source) return;
        queries.push(
          { source, selector: { kind: "session", sessionID: root } },
          { source, selector: { kind: "children", parentID: root } },
        );
      }
      return coveragePlan(task?.directory ?? "", queries);
    }

    if (!this.#hydrationInventoryComplete?.()) return;
    // These are the same checkout-local memberships used by recent rows.
    // Do not read all runtimes, or walk repository siblings/descendant paths.
    const targets = new Map<string, { instance: string; directory: string }>();
    for (const target of this.summaries.sessionScopes(scope.project)) {
      targets.set(JSON.stringify([target.instance, target.directory]), target);
    }
    if (!targets.size) {
      targets.set("", {
        instance: this.index.defaultInstance,
        directory: scope.project,
      });
    }
    for (const key of [...targets.keys()].sort()) {
      const { instance, directory } = targets.get(key)!;
      const source = sources.directory(instance);
      if (!source) return;
      queries.push({ source, selector: { kind: "directory", directory } });
    }
    return coveragePlan(this.summaries.leaf(scope.project), queries);
  }

  *#hydrationRows(): IterableIterator<HydrationRecordKey> {
    for (const { id } of this.#hydrationPrograms?.programs ?? []) {
      yield { kind: "program", id };
    }
    for (const id of this.#projects.keys()) {
      if (this.summaries.leaf(id) === id && !this.summaries.values.has(id)) {
        yield { kind: "project", id };
      }
    }
    for (const id of this.summaries.values.keys()) {
      yield { kind: "project", id };
    }
    for (const id of this.#tasks.keys()) yield { kind: "task", id };
    for (const id of this.index.metadataIDs()) yield { kind: "session", id };
  }

  #hydrationProject(directory: string): ProjectRecord | undefined {
    const summary = this.summaries.values.get(directory);
    if (this.summaries.leaf(directory) !== directory && !summary) return;
    const record = this.#projects.get(directory);
    if (record) return record;
    if (!summary) return;
    for (const scope of summary.scopes ?? []) {
      const saved = this.#projects.get(scope);
      if (saved && this.summaries.leaf(scope) === directory) {
        return { ...saved, directory };
      }
    }
    return { directory, added: false, inactive: false, lastVisit: 0 };
  }

  #hydrationEntity(
    kind: EntityState["kind"],
    id: string,
  ): EntityState | undefined {
    const entity = this.states.get(entityKey(kind, id));
    // Previous is a transition witness, not part of the shown row.
    return entity && { ...entity, previous: entity.state };
  }

  #hydrationRecord(
    { kind, id }: HydrationRecordKey,
  ): HydrationRecord | undefined {
    switch (kind) {
      case "program": {
        const programs = this.#hydrationPrograms?.programs;
        const position = programs?.findIndex((program) => program.id === id) ??
          -1;
        if (position < 0) return;
        const program = programs![position];
        return {
          kind,
          id,
          instance: null,
          updatedAt: 0,
          value: { program, entity: this.#hydrationEntity("program", id) },
          memberships: [{
            group: hydrationRoster,
            orderKey: `0${hydrationOrder(position)}`,
          }],
        };
      }
      case "project": {
        const project = this.#hydrationProject(id);
        if (!project) return;
        const summary = this.summaries.values.get(id);
        const displaySlot = this.#hydrationSlots.get(id);
        const membership = displaySlot === undefined
          ? undefined
          : this.#hydrationPrograms?.members[displaySlot.id];
        return {
          kind,
          id,
          instance: null,
          updatedAt: Math.max(
            project.lastVisit,
            project.inactiveAt ?? 0,
            summary?.lastActivity ?? 0,
          ),
          value: {
            project,
            summary,
            membership,
            displaySlot,
            entity: this.#hydrationEntity("project", id),
          },
          memberships: [{ group: hydrationRoster, orderKey: `1${id}` }],
        };
      }
      case "task": {
        const task = this.#tasks.get(id);
        if (!task) return;
        const project = this.summaries.leaf(task.directory);
        return {
          kind,
          id,
          instance: null,
          updatedAt: 0,
          value: {
            task,
            entity: this.#hydrationEntity("task", taskEntityID("task", id)),
          },
          memberships: [{
            group: hydrationGroupKey({ kind: "projectTasks", project }),
            orderKey: hydrationOrder(task.order),
          }],
        };
      }
      case "session": {
        const metadata = this.index.getMetadata(id);
        if (!metadata) return;
        const {
          hierarchyRevision: _revision,
          taskCreateMarker: _marker,
          ...session
        } = metadata;
        const hierarchy = this.index.hierarchy.node(id);
        session.hierarchy = hierarchy;
        const member = hierarchy?.membership;
        const task = member?.kind === "assigned" ? member.taskID : undefined;
        const orderKey = hydrationOrder(-session.timeUpdated);
        const memberships: HydrationRecord["memberships"] = [];
        if (task !== undefined) {
          memberships.push({
            group: hydrationGroupKey({ kind: "taskSessions", task }),
            orderKey,
          });
        }
        if (!session.deleted) {
          const project = this.summaries.sessionLeaf(session);
          memberships.push({
            group: hydrationGroupKey({ kind: "recentSessions", project }),
            orderKey,
          });
        }
        return {
          kind,
          id,
          instance: this.index.projectInstance(id),
          updatedAt: session.timeUpdated,
          value: { session, entity: this.#hydrationEntity("session", id) },
          memberships,
          referencedTask: task,
        };
      }
    }
  }

  #hydrationChanged(kind: HydrationRecordKey["kind"], id: string): void {
    this.#hydration?.enqueue({ kind, id });
  }

  #hydrationProjectChanged(directory: string): void {
    if (!this.#hydration) return;
    this.#hydrationChanged("project", directory);
    const leaf = this.summaries.leaf(directory);
    if (leaf !== directory) this.#hydrationChanged("project", leaf);
  }

  #hydrationFamilyChanged(root: string): void {
    if (!this.#hydration) return;
    for (const id of this.index.descendants(root)) {
      this.#hydrationChanged("session", id);
    }
  }

  #hydrationIndexChanged(entry: IndexMetadata, previous?: IndexMetadata): void {
    if (
      !previous || entry.parentID !== previous.parentID ||
      entry.directory !== previous.directory ||
      entry.owner !== previous.owner ||
      entry.projectID !== previous.projectID ||
      entry.checkoutRoot !== previous.checkoutRoot ||
      entry.taskCreateMarker !== previous.taskCreateMarker
    ) {
      this.#hydrationFamilyChanged(entry.id);
    } else this.#hydrationChanged("session", entry.id);
  }

  #hydrationEntityChanged(key: string): void {
    if (!this.#hydration) return;
    if (key.startsWith("session:")) {
      this.#hydrationChanged("session", key.slice(8));
    } else if (key.startsWith("task:task/")) {
      this.#hydrationChanged("task", key.slice(10));
    } else if (key.startsWith("project:")) {
      this.#hydrationChanged("project", key.slice(8));
    } else if (key.startsWith("program:")) {
      this.#hydrationChanged("program", key.slice(8));
    }
  }

  #syncHydrationPrograms(): void {
    if (!this.#hydrationInventoryComplete || !this.programs) return;
    const before = this.#hydrationPrograms;
    const frame = this.programs.frame(this.#user);
    const order = this.projectOrder.frame(this.#user);
    if (before === frame && order === this.#hydrationOrderFrame) return;
    this.#hydrationPrograms = frame;
    const changed = new Set<string>();
    if (order !== this.#hydrationOrderFrame) {
      this.#hydrationOrderFrame = order;
      const slots = new Map<string, HydrationDisplaySlot>();
      for (const [rank, { id, directories }] of order.projects.entries()) {
        for (const [ordinal, directory] of directories.entries()) {
          slots.set(directory, { id, rank, ordinal });
        }
      }
      for (const [directory, slot] of slots) {
        const before = this.#hydrationSlots.get(directory);
        if (
          before?.id !== slot.id || before.rank !== slot.rank ||
          before.ordinal !== slot.ordinal
        ) changed.add(directory);
      }
      for (const directory of this.#hydrationSlots.keys()) {
        if (!slots.has(directory)) changed.add(directory);
      }
      this.#hydrationSlots = slots;
    }
    const oldPositions = new Map(
      before?.programs.map((p, i) => [p.id, i] as const),
    );
    for (const [position, program] of frame.programs.entries()) {
      const old = oldPositions.get(program.id);
      oldPositions.delete(program.id);
      if (
        old !== position ||
        JSON.stringify(before?.programs[old]) !== JSON.stringify(program)
      ) {
        this.#hydrationChanged("program", program.id);
      }
    }
    for (const id of oldPositions.keys()) this.#hydrationChanged("program", id);
    const changedMemberships = new Set<string>();
    for (
      const id of new Set([
        ...Object.keys(before?.members ?? {}),
        ...Object.keys(frame.members),
      ])
    ) {
      const prior = before?.members[id], member = frame.members[id];
      if (prior?.program !== member?.program || prior?.by !== member?.by) {
        changedMemberships.add(id);
      }
    }
    if (changedMemberships.size) {
      for (const { id, directories } of order.projects) {
        if (changedMemberships.has(id)) {
          for (const directory of directories) changed.add(directory);
        }
      }
    }
    for (const directory of changed) this.#hydrationProjectChanged(directory);
  }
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
      this.#finishes.has(id) && this.#unseen(id, user)
    );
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
        const placements: [string, string][] = [];
        for (const { id, directory, projectID } of rows) {
          if (
            this.#finishes.has(id) && !this.index.getMetadata(id) &&
            this.#unseen(id, user)
          ) {
            placements.push([
              id,
              this.summaries.leaf(directory, projectID, instance),
            ]);
          }
        }
        this.summaries.restoreFinishes(placements);
      },
    );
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
    const entry = this.index.getMetadata(id);
    const runID = entry && this.supervision.terminalRun(entry);
    return this.#seenForRun(id, user, runID);
  }
  #seenForRun(id: string, user: string, runID?: string): number {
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
    return this.#viewKeys(view, true);
  }
  #viewKeys(view: ViewLease, legacy: boolean): string[] {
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
    if (legacy) {
      for (
        const task of this.#projectTasks(
          directory,
          view.selected ? [view.selected] : [],
        )
      ) {
        for (const id of task.sessions) ids.add(id);
        if (task.reopenSession && !task.closed) ids.add(task.reopenSession);
      }
    }
    const scopes = this.summaries.values.get(directory)?.scopes ?? [directory];
    for (const scope of scopes) {
      for (const id of this.#terminalSource?.owners(scope) ?? []) {
        if (!this.index.getMetadata(id)?.deleted) ids.add(id);
      }
    }
    if (legacy) {
      for (
        const entry of scopes.flatMap((scope) => this.index.catalog(scope))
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
    } else {
      for (const id of this.#visibleSessions) {
        const entry = this.index.snapshotEntry(id);
        if (entry && !entry.deleted && scopes.includes(entry.directory)) {
          ids.add(id);
        }
      }
    }
    return [...ids];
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
        ((ids, signal, selected) => this.hydrate!(ids, signal, selected)),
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
  #taskDirectories = new Map<string, Set<string>>();
  #taskDirectory(id: string, before?: string, next?: string): void {
    if (before === next) return;
    if (before !== undefined) {
      const ids = this.#taskDirectories.get(before);
      ids?.delete(id);
      if (!ids?.size) this.#taskDirectories.delete(before);
    }
    if (next !== undefined) {
      const ids = this.#taskDirectories.get(next) ?? new Set<string>();
      ids.add(id);
      this.#taskDirectories.set(next, ids);
    }
  }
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
  #templates: string[] = [];
  #closed = false;
  #discovered: string[] = [];
  #discoveryError = "";
  #discoveryPending = true;
  #scanVersion = 0;
  #policies: ReturnType<Projects["policies"]> = [];
  #seen = new Map<string, Map<string, number>>();
  #opened = new Map<string, Map<string, number | null>>();
  #finishes = new Map<string, number>();
  #transcriptMarkListeners = new Set<() => void>();
  #recordFinish(id: string, time: number): void {
    const previous = this.#finishes.get(id);
    if (previous !== undefined && previous >= time) return;
    const range = this.#attentionFinishes;
    if (range) {
      if (previous !== undefined) range.delete(hydrationOrder(previous) + id);
      range.set(hydrationOrder(time) + id, finishLeaf);
    }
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
    return !!this.#opened.get(this.user)?.has(id) &&
      (!task || !this.#tasks.get(task)?.closed);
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
  #visibleSessions = new Set<string>();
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
        value.kind === "session"
          ? entityRetainsTranscript(value)
          : value.kind !== "task"
      ) {
        this.#entityPublication.add(key);
      } else this.#entityPublication.delete(key);
      if (value.kind === "session") {
        if (entityRetainsVisibility(value)) this.#visibleSessions.add(value.id);
        else this.#visibleSessions.delete(value.id);
        this.#publication.settlement(value.id, value.evidence?.settlement);
      }
      this.#publication.capture("entities", key);
      this.#publication.queue(
        `entity:${key}`,
        { op: "entity.upsert", value },
        value.kind === "session" ? { sessionID: value.id } : {},
      );
      this.#hydrationEntityChanged(key);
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
      this.#publication.queue(
        `entity:${key}`,
        { op: "entity.remove", key },
        key.startsWith(session) ? { sessionID: key.slice(session.length) } : {},
      );
      this.#hydrationEntityChanged(key);
    }
  }
  #user = "";
  readonly states: EntityStates;
  readonly summaries: ProjectSummaries;
  readonly projectOrder: ProjectOrder;
  readonly programs?: ProjectPrograms;
  readonly signing?: SigningFeature;
  #evidence?: ProjectEvidenceReconciler;
  #pendingReactivation = new Set<string>();
  #topologyTail = Promise.resolve();
  #jobs = new Set<Promise<unknown>>();
  #principalWork?: { user: string; pending: Promise<void> };
  #materializedUser?: string;
  #principalGeneration = 0;
  #rankInstall?: (facts: ProjectOrderChanges) => void;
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
      selected?: string,
    ) => Promise<void>,
    readonly discoveryProject?: (directory: string, active: boolean) => void,
    entityClock?: EntityStates["clock"],
    programContainers?: ProgramContainerRuntime,
    requests?: Parameters<typeof taskCreate>[5],
    evidence?: {
      read: ReadProjectEvidence;
      diagnostic: (error: unknown) => void;
    },
    readonly durable?: InboxDurable,
  ) {
    this.taskCreation = taskCreate(
      stores.tasks,
      stores.seen,
      index,
      () => this.user,
      (directory, tx) => this.activate(directory, tx),
      requests,
      (ids, roots) => this.#taskProjection(ids, roots),
    );
    this.supervision = new SessionSupervision(
      (id) => index.projectInstance(id),
      durable ? (id) => this.#finishes.get(id) ?? 0 : undefined,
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
      (id) => this.#opened.get(this.user)?.get(id),
      (id) => this.index.hierarchy.node(id)?.membership,
      (id) => this.index.hierarchy.directory(id),
    );
    const identityOwner = new ProjectIdentity(
      stores.checkouts,
      index.defaultInstance,
    );
    if (durable && !stores.order) {
      throw new Error("Durable Inbox requires an acknowledged order reader");
    }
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
        durable && ((command) => this.#track(durable.execute(command))),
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
          this.#syncHydrationPrograms();
        }
      }));
      this.#stops.push(this.projectOrder.listen((user) => {
        if (user === this.#user) this.#syncHydrationPrograms();
      }));
    }
    if (!durable) this.#identity();
    this.#tasks = new Map(stores.tasks.list().map((task) => [task.id, task]));
    for (const task of this.#tasks.values()) {
      this.#taskDirectory(task.id, undefined, task.directory);
    }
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
    this.summaries = new ProjectSummaries(
      (id) => ({
        seen: this.#seenTerminal(id, this.user),
        finish: this.#finishes.get(id) ?? 0,
      }),
      (summary) => {
        this.#taskProjects.delete(summary.directory);
        this.#discoveryProject(summary.directory, summary);
        this.#publication.summary(summary.directory, summary);
        this.#hydrationProjectChanged(summary.directory);
      },
      (directory) => {
        this.#publication.summary(directory, null);
        this.#hydrationProjectChanged(directory);
      },
      this.supervision,
      identityOwner,
      (id) => index.projectInstance(id),
      this.states,
      undefined,
      durable ? undefined : (directories, revised) => {
        this.projectOrder.admit(this.user, directories, revised);
      },
    );
    this.index.hierarchy.configure(
      this.summaries.identity,
      () => [...this.#tasks.values()],
      (id) =>
        entityRequiresVisibility(this.states.get(entityKey("session", id))),
      this.taskCreation.pending,
    );
    if (evidence) {
      this.#evidence = new ProjectEvidenceReconciler(
        {
          evidenceRequest: (directory, roster) =>
            identityOwner.evidenceRequest(directory, roster),
          reconcileEvidence: (facts, current) => {
            if (durable) {
              return this.#topology(async () => {
                const plan = identityOwner.prepareReconcileEvidence(facts);
                return await this.#writeRank(
                  this.user,
                  [],
                  plan,
                  current,
                  (accept) => {
                    const change = accept();
                    this.#installSeedHierarchy(this.summaries.evidence(change));
                    return change;
                  },
                );
              });
            }
            const change = identityOwner.reconcileEvidence(facts);
            for (const entry of this.summaries.evidence(change)) {
              this.index.hierarchy.entry(entry);
              this.#observe(entry);
              this.#hydrationFamilyChanged(entry.id);
            }
            if (change.directories.size) this.index.hierarchy.invalidate();
            return change;
          },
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
        if (user === this.user) roster(true);
      }));
      // Native affiliation can supply fresh recovery hints without changing
      // rank or aliases. Reconcile the changed inputs, not the route they took.
      this.#stops.push(identityOwner.listen(() => roster(false)));
      roster(true);
    }
    for (const project of this.#projects.values()) {
      this.summaries.ensure(project.directory);
    }
    if (!durable) {
      for (const entry of index.snapshotEntries()) {
        const { digest: _digest, ...metadata } = entry;
        this.#bindLegacyTerminal(metadata);
        this.summaries.entry(metadata);
      }
    }
    if (!durable) {
      this.projectOrder.admit(
        this.user,
        [...index.snapshotEntries()].map((entry) => entry.directory),
      );
    }
    this.#stops.push(
      identityOwner.listen((directories) => {
        if (!this.#hydration) return;
        this.#hydrationCoverage?.reconcile();
        for (const directory of directories) {
          this.#hydrationProjectChanged(directory);
          for (const id of this.#taskDirectories.get(directory) ?? []) {
            this.#hydrationChanged("task", id);
          }
        }
      }),
      index.batchPublications((apply) => this.states.publicationPacket(apply)),
      index.batchStartupFinishes((entries) =>
        durable ? undefined : this.#prepareCatalogFinishes(entries)
      ),
      index.observeCatalogAdmission((entries) =>
        durable ? undefined : this.#admitCatalogFinishes(entries)
      ),
      durable
        ? index.bindDirectoryAdmission(() => this.#indexRankDependency())
        : index.observeDirectories((directories) =>
          this.projectOrder.admit(this.user, directories)
        ),
      index.observe((entry, previous, delta) => {
        if (
          delta &&
          JSON.stringify(entry.deleted) === JSON.stringify(previous?.deleted)
        ) return;
        this.#observe(entry, previous);
        const { digest: _digest, ...metadata } = entry;
        if (durable) {
          this.#hydrationIndexChanged(entry, previous);
          this.#background(
            this.#topology(() => this.#durableEntry(metadata, previous)),
          );
          return;
        }
        for (const affected of this.summaries.entry(metadata)) {
          // The same activity now belongs to its revised checkout projection.
          this.#observe(affected, affected);
          this.#hydrationFamilyChanged(affected.id);
        }
        this.#hydrationIndexChanged(entry, previous);
        if (previous && entry.parentID !== previous.parentID) {
          this.summaries.refresh();
        }
      }),
      index.observeRemoval((id) => {
        this.supervision.forget(id);
        this.summaries.remove(id);
        this.#hydrationFamilyChanged(id);
      }),
      index.listen((frame) => {
        if (frame.t === "index.snapshot") {
          this.#hydration?.reset();
          this.#hydrationCoverage?.reset();
        }
      }),
      index.observeAuthority((value, instance) => {
        this.summaries.authority(value, instance);
        this.#hydrationCoverage?.reconcile();
      }),
      index.observeSeeds((values, instance, current) => {
        if (durable) {
          return this.#topology(() =>
            this.#durableSeed(values, instance, current)
          );
        }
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
          if (known) known.inactive = project.inactive;
          else {this.#policies.push({
              user: change.user,
              directory: project.directory,
              inactive: project.inactive,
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
            this.#hydrationProjectChanged(directory);
            this.#discoveryProject(directory);
          }
        }
        if (pending.size) {
          this.#projectRanks.set(change.user, pending);
          this.#admitProjectRanks();
        } else this.#projectRanks.delete(change.user);
        if (change.remove.length) this.#summaryDirectories();
      }),
      stores.finishes.listen(({ session, time, terminal }) => {
        // A reentrant write can deliver a newer notification first.
        if (
          terminal === undefined || time < (this.#finishes.get(session) ?? 0)
        ) {
          return;
        }
        this.#recordFinish(session, time);
        if (durable) this.#projectObservedActivity(session, true);
        else this.summaries.mark(session);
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
        const renamedRoots = new Set<string>();
        for (const task of change.upsert) {
          const oldTask = this.#tasks.get(task.id);
          const before = oldTask?.sessions ?? [];
          if (
            oldTask?.directory !== task.directory ||
            before.some((id) => !task.sessions.includes(id)) ||
            task.sessions.some((id) => !before.includes(id))
          ) {
            this.#hydrationCoverage?.invalidate({
              kind: "taskSessions",
              task: task.id,
            });
          }
          if (
            oldTask &&
            (oldTask.name !== task.name || oldTask.directory !== task.directory)
          ) {
            for (const id of before) renamedRoots.add(id);
          }
          for (const id of before) {
            if (!task.sessions.includes(id)) changedRoots.add(id);
          }
          for (const id of task.sessions) {
            if (!before.includes(id)) changedRoots.add(id);
          }
          this.#invalidateTasks(task.directory);
          this.#taskDirectory(task.id, oldTask?.directory, task.directory);
          this.#tasks.set(task.id, task);
          this.#hydrationChanged("task", task.id);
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
          this.#hydrationCoverage?.invalidate({
            kind: "taskSessions",
            task: id,
          });
          const task = this.#tasks.get(id);
          for (const root of task?.sessions ?? []) changedRoots.add(root);
          if (task) this.#invalidateTasks(task.directory);
          this.#taskDirectory(id, task?.directory);
          this.#tasks.delete(id);
          this.#hydrationChanged("task", id);
          this.#publication.capture("tasks", id);
          this.#publication.queue(`task:${id}`, { op: "task.remove", id }, {
            directory: task?.directory ?? "",
            taskID: id,
          });
        }
        this.states.membershipChanged(changedRoots);
        for (const root of renamedRoots) changedRoots.add(root);
        for (const root of changedRoots) this.#hydrationFamilyChanged(root);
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
    if (durable) {
      this.#identity();
      for (const entry of index.snapshotEntries()) {
        this.#background(this.#topology(() => this.#durableEntry(entry)));
      }
    }
    for (const entry of index.snapshotEntries()) this.#observe(entry);
    void this.#scan();
  }
  #track<T>(work: Promise<T>): Promise<T> {
    this.#jobs.add(work);
    const done = () => this.#jobs.delete(work);
    void work.then(done, done);
    return work;
  }
  #background(work: Promise<unknown>): void {
    void work.catch((error) => {
      if (!this.#closed) this.durable?.diagnostic(error);
    });
  }
  #topology<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#topologyTail.then(() => {
      if (this.#closed) throw new DOMException("Inbox closed", "AbortError");
      return operation();
    });
    this.#topologyTail = result.then(() => {}, () => {});
    return this.#track(result);
  }

  /** Called only by the application writer's synchronous acknowledgement arm. */
  applyProjectOrder(facts: ProjectOrderChanges): undefined {
    const install = this.#rankInstall;
    if (!install) throw new Error("Unowned project rank acknowledgement");
    this.#rankInstall = undefined;
    install(facts);
    return undefined;
  }

  async #writeRank(
    user: string,
    directories: Iterable<string>,
    plan = this.summaries.identity.prepareCurrent(),
    current: () => boolean = () => true,
    install: (accept: () => IdentityChange) => IdentityChange = (accept) =>
      accept(),
    { force, order: admissionOrder }: {
      force?: boolean;
      order?: ProjectOrderAdmissionOrder;
    } = {},
  ): Promise<IdentityChange> {
    const identity = this.summaries.identity;
    const preview = identity.previewPreparedLearn(plan);
    const valid = () => !this.#closed && current();
    const unchanged = () => ({
      directories: new Set<string>(),
      repos: new Set<string>(),
    });
    if (!preview || !valid()) return unchanged();
    const checkout = identity.preparedWrite(plan);
    if (
      !checkout && !force &&
      !this.projectOrder.needsAdmission(user, directories)
    ) {
      return install(() => identity.acknowledgePreparedLearn(plan));
    }
    const step = this.index.diagnostics;
    const evidence = await prepareProjectOrderEvidence(
      preview,
      valid,
      undefined,
      step &&
        (() => beginSeedSlice(step, "prepare", seedPreparationBudgetMs)),
    );
    if (!evidence || !valid() || !preview.current()) return unchanged();
    const programs = this.programs, order = this.projectOrder.store;
    const labels = new Map(
      programs?.frame(user).execution?.flatMap(({ scope, label }) =>
        scope.kind === "project" ? [[scope.id, label] as const] : []
      ),
    );
    let change: IdentityChange = unchanged();
    let applied = false;
    this.#rankInstall = (facts) => {
      applied = true;
      const accept = () => identity.acknowledgePreparedLearn(plan);
      // The commit already happened. Even a producer which disconnected during
      // the write must leave the durable topology installed for the next one.
      change = this.#closed ? accept() : install(accept);
      this.projectOrder.accepted(user);
      if (programs && this.stores.signing) {
        projectProgramAcks(programs.store, order, this.stores.signing.store)({
          value: facts.programChanges,
        });
      } else {
        for (const rank of facts.programChanges.order) {
          order.publishCommitted(rank);
        }
        if (programs) {
          if (facts.programChanges.execution) {
            programs.store.policies.publishCommitted();
          }
          for (const program of facts.programChanges.programs) {
            programs.store.publishCommitted(program);
          }
          if (!facts.programChanges.programs.some((p) => p.user === user)) {
            programs.store.publishCommitted({ user });
          }
        }
      }
      if (this.#closed) return;
      for (const conflict of facts.execution) {
        const frame = {
          t: "execution.conflict" as const,
          directory: order.root(user, conflict.survivor)!,
          survivorName: labels.get(conflict.survivor),
          retiredName: labels.get(conflict.retired),
          ...conflict,
        };
        for (const listen of this.#notices) listen(frame);
      }
      for (const conflict of facts.signing) {
        for (const listen of this.#notices) {
          listen({ t: "signing.conflict", ...conflict });
        }
      }
    };
    try {
      await this.durable!.execute({
        name: "projectOrderAdmission",
        input: {
          user,
          replay: this.projectOrder.replay(user),
          directories: [...directories],
          ...(admissionOrder && { order: admissionOrder }),
          revised: [...preview.change.directories],
          evidence,
          checkout,
        },
      }, "catchup");
      if (!applied) {
        throw new Error(
          "Inbox did not receive the committed project rank facts",
        );
      }
      return change;
    } finally {
      this.#rankInstall = undefined;
    }
  }

  #indexRankDependency() {
    this.#identity();
    const user = this.user;
    const generation = this.#principalGeneration;
    const current = () =>
      !this.#closed && this.user === user &&
      this.#principalGeneration === generation;
    const committed = (directory: string) =>
      this.projectOrder.committedDirectory(user, directory);
    return {
      current,
      committed,
      track: (work: Promise<void>) => this.#background(this.#track(work)),
      admit: (directories: ReadonlySet<string>, live: () => boolean) => {
        const active = () => current() && live();
        const firstObserved = [...directories];
        const work = this.#topology(async () => {
          if (!active()) return false;
          if (firstObserved.every(committed)) return true;
          await this.#writeRank(
            user,
            firstObserved,
            undefined,
            active,
            undefined,
            { order: { firstObserved } },
          );
          if (!active()) return false;
          if (!firstObserved.every(committed)) {
            throw new Error(
              "Index directories missing from committed project order",
            );
          }
          return true;
        });
        return work;
      },
    };
  }

  async #durableEntry(
    requested: IndexMetadata,
    previous?: IndexMetadata,
  ): Promise<void> {
    const identity = this.summaries.identity;
    const entry = this.index.snapshotEntry(requested.id);
    if (!entry) return;
    const instance = this.index.projectInstance(entry.id);
    const current = () => this.#entryWitness(entry, instance) !== undefined;
    const plan = identity.prepareRemember(
      entry.directory,
      entry.projectID,
      entry.checkoutRoot,
      instance,
    );
    await this.#writeRank(
      this.user,
      [entry.directory],
      plan,
      current,
      (accept) => {
        const change = accept();
        const live = this.#entryWitness(entry, instance);
        // The committed checkout is still current authority, but an intervening
        // removal or move owns the session row. Do not replay the submitted row.
        if (!live) {
          this.#installSeedHierarchy(this.summaries.evidence(change));
          return change;
        }
        const { digest: _digest, ...metadata } = live;
        for (const affected of this.summaries.entry(metadata, change)) {
          this.#observe(affected, affected);
          this.#hydrationFamilyChanged(affected.id);
        }
        this.#hydrationIndexChanged(metadata, previous);
        if (previous && metadata.parentID !== previous.parentID) {
          this.summaries
            .refresh();
        }
        return change;
      },
    );
  }

  #entryWitness(entry: IndexMetadata, instance: string) {
    const live = this.index.snapshotEntry(entry.id);
    if (
      live && this.index.projectInstance(entry.id) === instance &&
      live.directory === entry.directory &&
      live.projectID === entry.projectID &&
      live.checkoutRoot === entry.checkoutRoot
    ) return live;
  }

  async #durableSeed(
    values: readonly ProjectSeed[],
    instance: string,
    current: () => boolean = () => true,
  ): Promise<void> {
    const identity = this.summaries.identity;
    const valid = () => !this.#closed && current();
    const section = this.index.diagnostics;
    const start = (work: "prepare" | "install") =>
      section && beginSeedSlice(section, work, seedPreparationBudgetMs);
    const plan = await identity.prepareLearn(values, instance, {
      current: valid,
      startSlice: () => start("prepare") ?? (() => {}),
    });
    if (!plan || !valid()) return;
    const prepared = await runServingTurn(() => {
      if (!valid()) return;
      const preview = identity.previewPreparedLearn(plan);
      if (preview) {
        return { preview, paths: new Set(preview.change.directories) };
      }
    });
    if (!prepared) return;
    const { preview, paths } = prepared;
    for (let startRow = 0; startRow < values.length && valid();) {
      const advanced = await runServingTurn(() => {
        if (!valid() || !preview.current()) return false;
        const end = start("prepare"),
          deadline = performance.now() + seedPreparationBudgetMs;
        try {
          for (let rows = 0; startRow < values.length && rows < 128; rows++) {
            const { directory } = values[startRow++];
            paths.add(identity.leaf(directory, undefined, instance));
            paths.add(preview.topology.leaf(directory, undefined, instance));
            if (performance.now() >= deadline) break;
          }
        } finally {
          end?.();
        }
        return true;
      });
      if (!advanced) return;
    }
    let accepted = false;
    const change = await this.#writeRank(
      this.user,
      paths,
      plan,
      valid,
      (accept) => {
        accepted = true;
        return accept();
      },
    );
    if (!accepted || this.#closed) return;
    const inventoryCurrent = valid();
    const entries = await publishProjectSlices(
      this.summaries.installAcknowledgedSeeds(
        inventoryCurrent ? values : [],
        instance,
        change,
        paths,
        inventoryCurrent,
      ),
      () => !this.#closed,
      section,
    );
    if (entries) {
      await publishProjectSlices(
        this.#seedHierarchySteps(entries),
        () => !this.#closed,
        section,
      );
    }
  }

  *#seedHierarchySteps(
    entries: readonly IndexMetadata[],
  ): Generator<void, void, void> {
    for (const entry of entries) {
      const current = this.index.getMetadata(entry.id);
      if (current) {
        this.index.hierarchy.entry(current);
        this.#observe(current);
        this.#hydrationFamilyChanged(current.id);
      }
      yield;
    }
    this.index.hierarchy.invalidate();
    this.#hydrationCoverage?.reconcile();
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
      this.#hydrationProjectChanged(directory);
      this.#discoveryProject(directory);
      this.summaries.ensure(directory);
    }
    return true;
  }
  #admitProjectRanks(): void {
    if (this.#closed) return;
    if (this.durable) {
      if (this.#rankRetryQueued) return;
      this.#rankRetryQueued = true;
      this.#background(this.#topology(async () => {
        try {
          for (const [user, directories] of this.#projectRanks) {
            this.#projectRanks.delete(user);
            try {
              await this.#writeRank(user, directories);
              if (
                !this.#closed &&
                [...directories].some((directory) =>
                  !this.projectOrder.committedDirectory(user, directory)
                )
              ) throw new Error("Saved projects missing from committed order");
              this.#settleProjectRanks(user, directories);
            } catch (error) {
              this.#settleProjectRanks(user, directories, { error });
              const pending = this.#projectRanks.get(user) ?? new Set<string>();
              for (const directory of directories) pending.add(directory);
              this.#projectRanks.set(user, pending);
              throw error;
            }
          }
          this.#summaryDirectories();
        } finally {
          this.#rankRetryQueued = false;
          if (
            !this.#closed && this.#projectRanks.size &&
            this.#rankRetry === undefined
          ) {
            this.#rankRetry = setTimeout(() => {
              this.#rankRetry = undefined;
              this.#admitProjectRanks();
            }, 1000);
          }
        }
      }));
      return;
    }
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
      if (execution?.localCommand) {
        if (!this.durable) throw new Error("No durable saved-project owner");
        await this.durable.execute({
          name: "projects.saveCreated",
          input: {
            principal,
            client_id: execution.key.clientID,
            intent_key: execution.key.key,
          },
        });
      } else {
        this.stores.projects.activate(principal, directory);
      }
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
          this.#closed || isCancellation(error) || storageProblem(error) ||
          (this.durable && inboxWriterRejection(error) === undefined)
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
    const before = opened ? hierarchy.node(sessionID)?.membership : undefined;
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
    await ctx.sessionDirectory(sessionID);
    if (!opened) return input;
    if (hierarchy.node(sessionID)?.ancestry !== "complete") {
      await prepareTaskHierarchy(ctx, this.index, sessionID);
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
    if (this.durable) {
      if (
        this.#materializedUser === user && this.#user === user ||
        this.#principalWork?.user === user || this.#closed
      ) return;
      const pending = this.#topology(async () => {
        if (this.user !== user) return;
        await this.durable!.execute({
          name: "projects.materialize",
          input: { user },
        });
        if (this.#closed || this.user !== user) return;
        this.#selectPrincipal(user);
        // Keep principal paths planned; only retained index additions have
        // observation precedence, as with the post-bind index dependency.
        const directories = new Set(this.#principalDirectories());
        const firstObserved: string[] = [];
        for (const { directory } of this.index.snapshotEntries()) {
          if (directories.has(directory)) continue;
          directories.add(directory);
          firstObserved.push(directory);
        }
        await this.#writeRank(
          user,
          directories,
          undefined,
          () => this.user === user,
          undefined,
          { force: true, order: { firstObserved } },
        );
        if (!this.#closed && this.user === user) {
          this.#materializedUser = user;
          this.#summaryDirectories();
          this.#refreshPrincipal(user);
        }
      });
      const work = this.#principalWork = { user, pending };
      // A synchronous view must never retain another principal's rows while
      // its own materialization is queued. Read only this user's WAL state.
      if (this.#user !== user) this.#selectPrincipal(user);
      const done = () => {
        if (this.#principalWork === work) this.#principalWork = undefined;
      };
      void pending.then(done, done);
      this.#background(pending);
      return;
    }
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
    if (this.#user !== user) this.#principalGeneration++;
    this.#user = user;
    this.#projects = new Map();
    this.#stagedProjects.clear();
    for (const project of this.stores.projects.list(user)) {
      this.#installSavedProject(project, false);
    }
    this.#publication.reset();
    this.#hydration?.reset();
    this.#hydrationCoverage?.reset();
    this.#entityPublication.clear();
    this.#visibleSessions.clear();
    this.states.reset();
  }
  #refreshPrincipal(user: string): void {
    if (this.programs) {
      this.states.programs(this.programs.groups(user));
      this.#syncHydrationPrograms();
    }
    for (const target of this.#operation?.targets() ?? []) {
      this.#operationInput(target);
    }
    this.summaries?.refresh();
  }
  /** Join principal materialization before publishing a new user's baseline. */
  async ready(): Promise<void> {
    if (!this.durable) return;
    do {
      this.#identity();
      await this.#principalWork?.pending;
    } while (!this.#closed && this.user !== this.#materializedUser);
  }
  /** Join observations already admitted to the writer and their projections. */
  async joinAcknowledgedObservations(): Promise<void> {
    while (this.#jobs.size) await Promise.all([...this.#jobs]);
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
    };
  }
  async baseline(signal?: AbortSignal): Promise<InboxBaseline> {
    if (this.durable) await this.ready();
    return await this.#publication.baseline(signal);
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
  close(): void | Promise<void> {
    if (this.#closed) return this.#closedWork;
    this.#closed = true;
    this.#transcriptMarkListeners.clear();
    this.#hydration?.close();
    this.#hydrationCoverage?.close();
    this.#coverageSources?.close();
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
    const evidence = this.#evidence?.close();
    this.states.close();
    this.signing?.close();
    this.programs?.close();
    this.projectOrder.close();
    for (const stop of this.#stops.splice(0)) stop();
    this.#publication.clearListeners();
    this.#notices.clear();
    if (this.durable) {
      return this.#closedWork = Promise.allSettled([...this.#jobs, evidence])
        .then(() => {});
    }
  }
  #closedWork?: Promise<void>;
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
      this.#hydrationFamilyChanged(entry.id);
    }
    this.index.hierarchy.invalidate();
    this.#hydrationCoverage?.reconcile();
  }
  #admitCatalogFinishes(entries: readonly IndexMetadata[]): void {
    const prepare = this.#prepareCatalogFinishes(entries);
    if (!prepare) return;
    try {
      this.stores.finishes.db.write(prepare);
    } catch (error) {
      if (!(error instanceof StorageFailure)) throw error;
      // Leave tokens unchanged. The normal row observer reports the failure
      // after installing the row, which storage recovery can then replay.
    }
  }
  #prepareCatalogFinishes(
    entries: readonly IndexMetadata[],
  ): ((tx: StoreWrite) => void) | undefined {
    const finishes = new Map<string, number>();
    for (const entry of entries) {
      const terminal = this.#newFinish(entry);
      if (terminal !== undefined && terminal > (finishes.get(entry.id) ?? 0)) {
        finishes.set(entry.id, terminal);
      }
    }
    if (!finishes.size) return;
    const store = this.stores.finishes;
    return (tx) => {
      // Expose the committed packet before calling any per-key listener.
      store.db.afterCommit(tx, () => {
        for (const [id, terminal] of finishes) {
          this.#recordFinish(id, terminal);
        }
      });
      for (const [id, terminal] of finishes) store.observe(id, terminal, tx);
    };
  }
  #observe(
    entry: IndexMetadata,
    previous?: IndexMetadata,
    tx?: StoreWrite,
  ): void {
    const s = this.stores;
    const durable = this.durable;
    this.summaries.restoredFinish(entry.id);
    if (!durable) this.#bindLegacyTerminal(entry, tx);
    const terminal = this.#newFinish(entry);
    if (!durable && terminal !== undefined) {
      s.finishes.observe(entry.id, terminal, tx);
    }
    const observe: InboxObserverCommands["inbox.observeActivity"]["input"] = {
      session: entry.id,
      terminal,
      legacy: durable ? this.#unboundLegacyTerminal(entry) : undefined,
      reactivate: [],
    };
    let nativeAttention = false;
    const supervision = this.states.session(
      entry,
      this.#seenTerminal(entry.id, this.user),
      this.#finishes.get(entry.id),
      durable && terminal !== undefined && previous
        ? {
          acknowledged: this.#seenForRun(
            entry.id,
            this.user,
            entry.activity?.runID,
          ),
          receive: (candidate) => {
            nativeAttention = this.supervision.newAttention(
              entry,
              previous,
              candidate,
            );
          },
        }
        : undefined,
    );
    if (
      previous && (nativeAttention ||
        this.supervision.newAttention(entry, previous, supervision))
    ) {
      const node = this.index.hierarchy.node(entry.id);
      const id = node?.taskID;
      const task = id ? this.#tasks.get(id) : undefined;
      if (task?.closed && durable) {
        if (node?.rootID) {
          observe.reopen = {
            id: task.id,
            closeRevision: task.closeRevision ?? 0,
            root: node.rootID,
          };
        }
      } else if (task?.closed) {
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
    if (!durable) this.#savedReactivation(entry, active, tx);
    else {
      observe.reactivate = this.#reactivationTargets(
        entry,
        active,
        this.#policies,
        terminal,
      );
      if (
        observe.terminal !== undefined || observe.legacy || observe.reopen ||
        observe.reactivate.length
      ) {
        this.#background(
          this.#track(
            durable.execute({ name: "inbox.observeActivity", input: observe }),
          ).then(() => {
            // Finishes owns its own commit notification. Binding a legacy
            // acknowledgement may commit without changing that watermark.
            if (observe.legacy) this.#projectObservedActivity(entry.id);
          }),
        );
      }
    }
  }
  #projectObservedActivity(id: string, advanced = false): void {
    if (this.#closed) return;
    const entry = this.index.getMetadata(id);
    if (entry) {
      this.states.session(entry, this.#seenTerminal(id, this.user));
      if (
        advanced && !entry.deleted &&
        [...new Set([...this.#seen.keys(), this.user])].some((user) =>
          this.#unseen(id, user)
        )
      ) this.promote?.(id);
    }
    this.summaries.attentionChanged(id);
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
  ): void {
    const targets = this.#reactivationTargets(
      entry,
      active,
      tx ? this.stores.projects.policies() : this.#policies,
    );
    if (this.durable) {
      if (targets.length) {
        this.#background(this.#track(this.durable.execute({
          name: "inbox.observeActivity",
          input: { session: entry.id, reactivate: targets },
        })));
      }
    } else {for (const { user, directory } of targets) {
        this.stores.projects.reactivate(user, directory, tx);
      }}
  }
  #reactivationTargets(
    entry: IndexMetadata,
    active: boolean,
    policies: readonly { user: string; directory: string; inactive: boolean }[],
    terminal?: number,
  ): { user: string; directory: string }[] {
    // Joined writes have not published their policy changes yet. Revalidate
    // against that transaction's current rows, using the same activity owner.
    const leaf = this.summaries.sessionLeaf(entry);
    const context = this.summaries.context(leaf);
    // A clone's old root policy remains stored for a later split. Its activity
    // already lifts the group's presentation via the shared entity rollup.
    const targets: { user: string; directory: string }[] = [];
    this.#pendingReactivation.delete(entry.id);
    for (const project of policies) {
      if (
        !entry.deleted &&
        (project.directory === leaf || project.directory === context ||
          project.directory === entry.directory) &&
        project.inactive &&
        (active ||
          (terminal === undefined
            ? this.#unseen(entry.id, project.user)
            : this.supervision.observeNative(
              entry,
              this.#seenForRun(entry.id, project.user, entry.activity?.runID),
            ).unseen === true))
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
  #unboundLegacyTerminal(
    entry: IndexMetadata,
  ): { terminal: number; runID: string } | undefined {
    const proof = this.#legacyTerminal(entry);
    if (!proof) return;
    for (const [user, marks] of this.#seen) {
      if (
        marks.get(entry.id) === proof.terminal &&
        this.stores.seen.runTerminal(user, entry.id, proof.runID) !==
          proof.terminal
      ) return proof;
    }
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
  activate(directory: string, tx?: StoreWrite): void {
    this.stores.projects.activate(this.user, directory, tx);
  }
  #inactiveWitness(principal: string, directory: string, inactive: boolean) {
    const policies = this.#policies.filter((p) =>
      p.user !== principal || p.directory !== directory
    );
    policies.push({ user: principal, directory, inactive });
    const reactivate = new Map<string, { user: string; directory: string }>();
    for (const entry of this.index.snapshotEntries()) {
      const leaf = this.summaries.sessionLeaf(entry);
      if (
        entry.directory !== directory && leaf !== directory &&
        this.summaries.context(leaf) !== directory
      ) continue;
      const { nativeActive } = this.supervision.session(
        entry,
        this.#seenTerminal(entry.id, principal),
        this.#finishes.get(entry.id),
      );
      for (
        const p of this.#reactivationTargets(entry, nativeActive, policies)
      ) {
        reactivate.set(JSON.stringify([p.user, p.directory]), p);
      }
    }
    return [...reactivate.values()];
  }
  async #scan(): Promise<void> {
    const version = ++this.#scanVersion;
    this.#discoveryPending = true;
    // Retired template results must not survive a new configuration.
    this.#discovered = [];
    this.#discoveryError = "";
    try {
      const paths = await this.scan(this.#templates);
      if (this.#closed || version !== this.#scanVersion) return;
      if (this.durable) {
        await this.#topology(() =>
          this.#writeRank(
            this.user,
            paths,
            undefined,
            () => version === this.#scanVersion,
          )
        );
        if (this.#closed || version !== this.#scanVersion) return;
      } else this.projectOrder.admit(this.user, paths);
      this.#discovered = paths;
      this.#summaryDirectories();
    } catch (error) {
      if (this.#closed || version !== this.#scanVersion) return;
      this.#discoveryError = errorMessage(error);
    }
    this.#discoveryPending = false;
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
  ): Promise<void> {
    await ctx.sessionDirectories(
      entries.flatMap(({ sessionID }) =>
        this.index.getMetadata(sessionID)?.deleted ? [] : [sessionID]
      ),
    );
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

  async #completeAddedProject(ctx: RpcContext, session: ContentSession) {
    requireCreatedTaskMatch(!session.parentID);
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
    if (execution?.localCommand) {
      return acknowledgedCreatedSession(execution.localCommand({
        name: "projects.add",
        input: needsRank ? { activated: true } : {},
      }));
    }
    const { projects, tasks, seen } = this.stores;
    function place(tx: StoreWrite) {
      placeCreatedTask(tasks, seen, principal, session, { directory }, tx);
      if (!needsRank) projects.activate(principal, directory, tx);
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
    rpc.register("hydration.check", {
      execution: readExecution(() => ({ resource: "inbox-hydration" })),
      params: (raw) => {
        try {
          return parseHydrationCheck(raw);
        } catch (error) {
          hydrationParamsError(error);
        }
      },
      handler: (ctx, params) =>
        this.checkHydration(
          params,
          ctx.execution?.signal ?? ctx.request?.signal,
          ctx.request?.indexRevision,
        ),
    });
    rpc.register("projects.list", {
      execution: readExecution(() => ({ resource: "projects" })),
      params: () => undefined,
      handler: async () => {
        if (this.durable) await this.ready();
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
      execution: {
        ...localResultExecution(
          (p: ProjectMove) => ({ resource: `project-order:${p.id}` }),
          orderMoveReceipt,
          savedOrder,
        ),
        durable: "projects.move",
      },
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
        if (ctx.execution?.localCommand) {
          const command = ctx.execution.localCommand;
          return this.ready().then(() =>
            command({ name: "projects.move", input: p })
          ).then(savedOrder);
        }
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
        durable: "projects.add",
        checkpoint: (receipt) =>
          receipt.kind === createdReceipt.kind
            ? createdReceipt.validate(receipt)
            : projectSessionReceipt.validate(receipt),
        recover: async (ctx, record, execution) => {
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
              result: await this.#completeAddedProject(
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
        return this.#completeAddedProject(ctx, session);
      },
    });
    rpc.register("projects.inactive", {
      execution: {
        ...localExecution(
          (p: { directory: string }) => ({ directory: p.directory }),
          projectReceipt,
        ),
        durable: "projects.inactive",
      },
      params(p) {
        if (typeof p.inactive !== "boolean") {
          throw new HarnessError("params", "Expected inactive boolean");
        }
        return {
          directory: projectPath(text(p, "directory")!),
          inactive: p.inactive,
        };
      },
      handler: (ctx, p) => {
        const command = ctx.execution?.localCommand;
        if (command) {
          const principal = user();
          return this.ready().then(async () => {
            if (principal !== user()) {
              throw new HarnessError("params", "Project view changed");
            }
            const result = await command({
              name: "projects.inactive",
              input: {
                ...p,
                reactivate: this.#inactiveWitness(
                  principal,
                  p.directory,
                  p.inactive,
                ),
              },
            });
            return result.value;
          });
        }
        return localWrite(ctx, (tx) => {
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
        }, projectReceipt);
      },
    });
    rpc.register("projects.visit", {
      execution: {
        ...localExecution(
          (p: { directory: string }) => ({ directory: p.directory }),
          visitReceipt,
        ),
        durable: "projects.visit",
      },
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
        ctx.execution?.localCommand
          ? ctx.execution.localCommand({ name: "projects.visit", input: p })
            .then(({ value }) => value)
          : localWrite(ctx, (tx) => {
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
      execution: {
        ...localExecution(
          () => ({ resource: "project-templates" }),
          templatesReceipt,
        ),
        durable: "projects.templates",
      },
      params: (p) => strings(p, "templates").map(pathTemplate),
      handler: (ctx, templates) =>
        ctx.execution?.localCommand
          ? ctx.execution.localCommand({
            name: "projects.templates",
            input: { templates },
          }).then(({ value }) => value)
          : localWrite(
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
        durable: "sessions.seen",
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
        const entries = (runID || value?.runID) && !matching
          ? []
          : [{ sessionID: id, terminal, runID }];
        if (!entries.length) await ctx.sessionDirectory(id);
        await this.#validateAcknowledgement(ctx, entries);
        if (ctx.execution?.localCommand) {
          return (await ctx.execution.localCommand({
            name: "sessions.seen",
            input: { entries },
          })).value;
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
        durable: "sessions.opened",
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
        if (ctx.execution?.localCommand) {
          return (await ctx.execution.localCommand({
            name: "sessions.opened",
            input,
          })).value;
        }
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
        durable: "sessions.acknowledge",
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
        if (p.scope === "subtree") await ctx.sessionDirectory(p.sessionID);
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
        await this.#validateAcknowledgement(ctx, sessions);
        if (ctx.execution?.localCommand) {
          return (await ctx.execution.localCommand({
            name: "sessions.acknowledge",
            input: { sessions },
          })).value;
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
