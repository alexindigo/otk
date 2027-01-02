// SPDX-License-Identifier: LGPL-3.0-only
import {
  entityKey,
  entityRetainsTranscript,
  type EntitySelectionFrame,
  type EntityState,
  type InboxBaseline,
  type InboxOp,
  type InboxSnapshot,
  isCancellation,
  type ServerFrame,
  type TaskRecord,
  type ViewLease,
} from "@otk/protocol";
import type { Tasks } from "@otk/store";
import type { EntityStates } from "../index/entity-states.ts";
import type { ProjectSummaries } from "../index/project-summaries.ts";
import type { IndexStore } from "../index/store.ts";
import type { FrameSource } from "../ws/connections.ts";

import type { EntityChange, InboxFlushBatch } from "./inbox-publication.ts";

type HydrateInboxKeys = (
  ids: readonly string[],
  signal?: AbortSignal,
  selected?: string,
) => Promise<void>;

/** Acquire genuinely missing lease metadata through the Inbox's keyed owner. */
export async function hydrateInboxViewMetadata(
  view: ViewLease,
  o: {
    index: Pick<IndexStore, "getMetadata">;
    hydrate?: HydrateInboxKeys;
    keys?: Iterable<string>;
    labels?: Iterable<string>;
  },
  signal?: AbortSignal,
): Promise<void> {
  const keys = new Set([
    ...(view.selected ? [view.selected] : []),
    ...view.crumbs,
    ...o.keys ?? [],
    ...view.rows,
  ]);
  // A new epoch projects existing rows again; only missing metadata needs I/O.
  const missing = new Set<string>();
  for (const key of keys) {
    const metadata = o.index.getMetadata(key);
    if (!metadata) missing.add(key);
    else if (metadata.parentID) keys.add(metadata.parentID);
  }
  // Label-only leases don't expand the known family, just like IndexView.
  for (const key of o.labels ?? []) {
    if (!keys.has(key) && !o.index.getMetadata(key)) missing.add(key);
  }
  if (missing.size) await o.hydrate?.([...missing], signal, view.selected);
}

export interface InboxViewHydrator {
  schedule(scope: ViewLease, signal?: AbortSignal): Promise<void>;
  abort(): void;
}

/** Own at most one in-flight view hydration, cancelling superseded epochs or
 * closed views cleanly while swallowing aborts and reporting non-abort errors. */
export function createInboxViewHydrator(
  run: (scope: ViewLease, signal: AbortSignal) => Promise<void>,
  onError: (error: unknown) => void = (error) =>
    console.warn("Inbox view metadata hydration failed", error),
): InboxViewHydrator {
  let active: AbortController | undefined;
  return {
    schedule(scope: ViewLease, signal?: AbortSignal): Promise<void> {
      active?.abort();
      if (signal?.aborted) {
        active = undefined;
        return Promise.resolve();
      }
      const controller = new AbortController();
      active = controller;
      const onAbort = () => controller.abort(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      const execute = async () => {
        try {
          await run(scope, controller.signal);
        } catch (error) {
          if (
            !controller.signal.aborted && !signal?.aborted &&
            !isCancellation(error)
          ) {
            onError(error);
          }
        } finally {
          signal?.removeEventListener("abort", onAbort);
          if (active === controller) active = undefined;
        }
      };
      return execute();
    },
    abort(): void {
      active?.abort();
      active = undefined;
    },
  };
}

/** Project live task:* entity changes for one view, delivering connection-wide
 * attended tasks, view-listed tasks, and removals when an attended task clears. */
export function projectTaskEntityChanges(
  changes: readonly EntityChange[],
  deliveredTaskStates: Map<string, EntityState>,
  o: {
    isPublishedTask(key: string): boolean;
    isListedTask(id: string): boolean;
    hasState(key: string): boolean;
  },
): { entities: Record<string, EntityState>; remove: string[] } {
  const entities: Record<string, EntityState> = {};
  const remove: string[] = [];
  const taskPrefix = entityKey("task", "");
  for (const change of changes) {
    if (change.kind === "upsert" && change.value.kind === "task") {
      const key = entityKey("task", change.value.id);
      if (o.isPublishedTask(key) || o.isListedTask(change.value.id)) {
        deliveredTaskStates.set(key, change.value);
        entities[key] = change.value;
      } else if (deliveredTaskStates.delete(key)) {
        remove.push(key);
      }
      continue;
    }
    if (change.kind === "remove" && change.key.startsWith(taskPrefix)) {
      const id = change.key.slice(taskPrefix.length);
      if (
        (!o.isListedTask(id) || !o.hasState(change.key)) &&
        deliveredTaskStates.delete(change.key)
      ) {
        remove.push(change.key);
      }
    }
  }
  return { entities, remove };
}

/** Decorate the socket's selected session with server-owned composer link and task key. */
export function selectedSessionEntity(
  states: Pick<EntityStates, "composerLink" | "taskOf">,
  value: EntityState,
): EntityState {
  const task = states.taskOf(value.id);
  return {
    ...value,
    composerLink: states.composerLink(value.id),
    ...(task ? { taskKey: entityKey("task", task) } : {}),
  };
}

/** Build selection-scoped metadata without mutating EntityState records. */
export function selectedSessionMeta(
  states: Pick<EntityStates, "get" | "composerLink" | "taskOf">,
  scope: Pick<ViewLease, "epoch" | "selected">,
): EntitySelectionFrame {
  if (!scope.selected) return { epoch: scope.epoch, sessionID: null };
  if (!states.get(entityKey("session", scope.selected))) {
    return { epoch: scope.epoch, sessionID: scope.selected };
  }
  const task = states.taskOf(scope.selected);
  return {
    epoch: scope.epoch,
    sessionID: scope.selected,
    composerLink: states.composerLink(scope.selected),
    ...(task ? { taskKey: entityKey("task", task) } : {}),
  };
}

/** Compare selection-scoped metadata independent of view epoch. */
export function sameSelectionMeta(
  a: EntitySelectionFrame | undefined,
  b: EntitySelectionFrame,
): boolean {
  if (!a || a.sessionID !== b.sessionID) return false;
  if (a.sessionID === null || b.sessionID === null) return true;
  return a.composerLink === b.composerLink && a.taskKey === b.taskKey;
}

/** Strip selection-scoped composerLink/taskKey from a snapshot entity map so
 * the wire `entities` record and `delivered` hold pure EntityStates. */
export function stripSelectionDecoration(
  entities: Readonly<Record<string, EntityState>> | undefined,
): Record<string, EntityState> {
  const result: Record<string, EntityState> = {};
  for (const [key, value] of Object.entries(entities ?? {})) {
    if (
      value.kind === "session" &&
      (value.composerLink !== undefined || value.taskKey !== undefined)
    ) {
      const { composerLink: _c, taskKey: _t, ...pure } = value;
      result[key] = pure;
    } else {
      result[key] = value;
    }
  }
  return result;
}

/** Build one atomic `inbox.entities` frame on the single immediate stream. */
export function buildEntityFrame(input: {
  generation: string;
  entityRevision: number;
  baseline?: true;
  entities?: Readonly<Record<string, EntityState>>;
  remove?: readonly string[];
  live?: true;
  selection?: EntitySelectionFrame;
}): Extract<ServerFrame, { t: "inbox.entities" }> | undefined {
  const entities = input.entities && Object.keys(input.entities).length
    ? { ...input.entities }
    : undefined;
  const remove = input.remove?.length ? [...input.remove] : undefined;
  if (!input.baseline && !entities && !remove && !input.selection) {
    return undefined;
  }
  return {
    t: "inbox.entities",
    generation: input.generation,
    entityRevision: input.entityRevision,
    ...(input.baseline ? { baseline: true as const } : {}),
    ...(entities ? { entities } : {}),
    ...(remove ? { remove } : {}),
    ...(input.live ? { live: true as const } : {}),
    ...(input.selection ? { selection: input.selection } : {}),
  };
}

export function openInboxView(
  view: () => ViewLease,
  id: string,
  entries: () => ReadonlySet<string>,
  o: {
    index: IndexStore;
    states: EntityStates;
    summaries: ProjectSummaries;
    tasks: Tasks;
    taskScopes: Map<string, () => ViewLease>;
    views: Map<string, () => InboxBaseline>;
    publications: Set<(batch: InboxFlushBatch) => void>;
    generation(): string;
    taskRevision(): number;
    entityRevision(): number;
    summaryRevision(): number;
    listedTasks(view: ViewLease): Iterable<string>;
    publishedTaskKeys(): Iterable<string>;
    isPublishedTask(key: string): boolean;
    directory(view: ViewLease): string | undefined;
    projectTasks(
      directory: string,
      entries: Iterable<string>,
    ): readonly TaskRecord[];
    seen(id: string): number | undefined;
    finish(id: string): number | undefined;
    flush(): void;
    get(view: ViewLease, leased: ReadonlySet<string>): InboxSnapshot;
    socketSnapshot(value: InboxBaseline): readonly string[];
    listen(listener: (frame: ServerFrame) => void): () => void;
    keys(view: ViewLease): string[];
    hydrate?: HydrateInboxKeys;
    onHydrationError?: (error: unknown) => void;
  },
): FrameSource {
  o.taskScopes.set(id, view);
  const listeners = new Set<(frame: ServerFrame) => void>();
  let revision = 0;
  let deliveredTasks = new Map<string, TaskRecord>();
  let deliveredTaskStates = new Map<string, EntityState>();
  let deliveredListing = o.states.listingRevision;
  let deliveredSelectedTask: string | undefined;
  const selectedTaskOf = (scope: ViewLease): string | undefined =>
    scope.selected ? o.states.taskOf(scope.selected) : undefined;
  const reconcileTaskStates = (): {
    entities: Record<string, EntityState>;
    remove: string[];
  } => {
    if (!delivered) return { entities: {}, remove: [] };
    const entities: Record<string, EntityState> = {};
    const remove: string[] = [];
    const next = new Map<string, EntityState>();
    const scope = view();
    const selectedTask = selectedTaskOf(scope);
    const keys = new Set<string>(o.publishedTaskKeys());
    for (const taskID of o.listedTasks(scope)) {
      keys.add(entityKey("task", taskID));
    }
    if (selectedTask) keys.add(entityKey("task", selectedTask));
    for (const key of keys) {
      const value = o.states.get(key);
      if (!value || next.has(key)) continue;
      next.set(key, value);
      if (value !== deliveredTaskStates.get(key)) {
        entities[key] = value;
      }
    }
    for (const key of deliveredTaskStates.keys()) {
      if (!next.has(key)) remove.push(key);
    }
    deliveredTaskStates = next;
    deliveredListing = o.states.listingRevision;
    deliveredSelectedTask = selectedTask;
    return { entities, remove };
  };
  type Facts = {
    seen?: number;
    finish?: number;
    entity?: EntityState;
  };
  let delivered: Map<string, Facts> | undefined;
  const deliveredLease = new Set<string>();
  let deliveredSelection: string | undefined;
  let deliveredSelectionMeta: EntitySelectionFrame | undefined;
  let deliveredDirectory: string | undefined;
  let deliveredEpoch = -1;
  // Marks follow the index lease; entities follow its union with selection & D82.
  // `delivered` holds strictly stripped pure EntityStates without selection metadata.
  const reconcileSessions = (
    ids: Iterable<string>,
    leased: ReadonlySet<string>,
    selected?: string,
  ): {
    markOps: InboxOp[];
    entities: Record<string, EntityState>;
    remove: string[];
  } => {
    if (!delivered) return { markOps: [], entities: {}, remove: [] };
    const markOps: InboxOp[] = [];
    const entities: Record<string, EntityState> = {};
    const remove: string[] = [];
    for (const sessionID of ids) {
      const inView = leased.has(sessionID), before = delivered.get(sessionID);
      const entity = o.states.get(entityKey("session", sessionID));
      const current: Facts = {
        seen: inView ? o.seen(sessionID) : undefined,
        finish: inView ? o.finish(sessionID) : undefined,
        entity: inView || sessionID === selected ||
            entityRetainsTranscript(entity)
          ? entity
          : undefined,
      };
      if (current.seen !== undefined && current.seen !== before?.seen) {
        markOps.push({ op: "seen", sessionID, time: current.seen });
      }
      if (current.finish !== undefined && current.finish !== before?.finish) {
        markOps.push({ op: "finish", sessionID, time: current.finish });
      }
      if (JSON.stringify(current.entity) !== JSON.stringify(before?.entity)) {
        const key = entityKey("session", sessionID);
        if (current.entity) entities[key] = current.entity;
        else remove.push(key);
      }
      if (inView) deliveredLease.add(sessionID);
      else deliveredLease.delete(sessionID);
      if (inView || current.entity) delivered.set(sessionID, current);
      else delivered.delete(sessionID);
    }
    return { markOps, entities, remove };
  };
  const reconcileTasks = (): InboxOp[] => {
    if (!delivered) return [];
    const ops: InboxOp[] = [];
    const scope = view(), directory = o.directory(scope);
    const tasks = new Map(
      (directory ? o.projectTasks(directory, entries()) : []).map((
        task,
      ) => [task.id, task]),
    );
    for (const taskID of deliveredTasks.keys()) {
      if (!tasks.has(taskID)) ops.push({ op: "task.remove", id: taskID });
    }
    for (const [taskID, task] of tasks) {
      if (JSON.stringify(deliveredTasks.get(taskID)) !== JSON.stringify(task)) {
        ops.push({ op: "task.upsert", task: structuredClone(task) });
      }
    }
    deliveredTasks = new Map(
      [...tasks].map(([taskID, task]) => [taskID, structuredClone(task)]),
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
      generation: o.generation(),
      from,
      revision,
      ops,
      taskRevision: o.taskRevision(),
      ...(admitted ? { admitted: true as const } : {}),
    });
  };
  const emitEntities = (input: {
    entityRevision: number;
    baseline?: true;
    entities?: Readonly<Record<string, EntityState>>;
    remove?: readonly string[];
    live?: true;
    selection?: EntitySelectionFrame;
  }) => {
    const frame = buildEntityFrame({
      generation: o.generation(),
      ...input,
    });
    if (frame) emit(frame);
  };
  const baseline = (): InboxBaseline => {
    o.flush();
    const scope = view(), leased = entries(), inbox = o.get(scope, leased);
    const rawDirectory = o.directory(scope);
    const taskDirectory = rawDirectory !== undefined
      ? o.summaries.leaf(rawDirectory)
      : null;
    const pureEntities = stripSelectionDecoration(inbox.entities);
    deliveredTasks = new Map(
      inbox.tasks.map((task) => [task.id, structuredClone(task)]),
    );
    deliveredTaskStates = new Map(
      Object.entries(pureEntities).filter(([, value]) => value.kind === "task"),
    );
    deliveredListing = o.states.listingRevision;
    deliveredSelectedTask = selectedTaskOf(scope);
    deliveredLease.clear();
    for (const leasedID of leased) deliveredLease.add(leasedID);
    deliveredSelection = scope.selected;
    deliveredSelectionMeta = selectedSessionMeta(o.states, scope);
    deliveredDirectory = scope.directory;
    deliveredEpoch = scope.epoch;
    delivered = new Map<string, Facts>([...leased].map((leasedID) => [
      leasedID,
      {
        seen: inbox.seen[leasedID],
        finish: inbox.finishes[leasedID],
        entity: pureEntities[entityKey("session", leasedID)],
      },
    ]));
    for (const entity of Object.values(pureEntities)) {
      if (entity.kind !== "session") continue;
      const facts = delivered.get(entity.id);
      if (facts) facts.entity = entity;
      else delivered.set(entity.id, { entity });
    }
    return {
      generation: o.generation(),
      revision,
      epoch: scope.epoch,
      taskDirectory,
      summaryRevision: o.summaryRevision(),
      taskRevision: o.taskRevision(),
      entityRevision: o.entityRevision(),
      inbox,
    };
  };
  o.views.set(id, baseline);
  const stop = o.listen((frame) => {
    // The first baseline already includes the summary prefix.
    if (
      (frame.t === "inbox.settlement" || frame.t === "inbox.opened" ||
        frame.t === "inbox.summaries") &&
      !delivered
    ) return;
    if (frame.t !== "inbox.patch" && frame.t !== "inbox.entities") emit(frame);
  });
  const publish = (batch: InboxFlushBatch) => {
    if (!delivered) return;
    const scope = view(),
      directory = o.directory(scope);
    const bulkOps = batch.publications.filter((change) =>
      change.sessionID === undefined && change.taskID === undefined
    )
      .filter((change) =>
        change.directory !== undefined
          ? directory !== undefined &&
            (o.summaries.values.get(directory)?.scopes ?? [directory])
              .includes(change.directory)
          : true
      ).map((change) => change.value);
    const taskPrefix = entityKey("task", "");
    const entities: Record<string, EntityState> = {};
    const remove: string[] = [];
    for (const change of batch.entities) {
      if (change.sessionID !== undefined || change.key.startsWith(taskPrefix)) {
        continue;
      }
      if (change.kind === "upsert") entities[change.key] = change.value;
      else remove.push(change.key);
    }
    const selectedTask = selectedTaskOf(scope);
    const listingChanged = deliveredListing !== o.states.listingRevision;
    const selectedTaskChanged = selectedTask !== deliveredSelectedTask;
    if (!listingChanged && !selectedTaskChanged) {
      let listed: Set<string> | undefined;
      const taskChanges = projectTaskEntityChanges(
        batch.entities,
        deliveredTaskStates,
        {
          isPublishedTask: o.isPublishedTask,
          isListedTask: (taskID) => {
            if (taskID === selectedTask) return true;
            listed ??= new Set(o.listedTasks(scope));
            return listed.has(taskID);
          },
          hasState: (key) => o.states.get(key) !== undefined,
        },
      );
      Object.assign(entities, taskChanges.entities);
      remove.push(...taskChanges.remove);
    } else {
      const taskChanges = reconcileTaskStates();
      Object.assign(entities, taskChanges.entities);
      remove.push(...taskChanges.remove);
    }
    const sessions = new Set<string>();
    for (const change of batch.publications) {
      if (change.sessionID !== undefined) sessions.add(change.sessionID);
    }
    for (const change of batch.entities) {
      if (change.sessionID !== undefined) sessions.add(change.sessionID);
    }
    if (
      scope.selected &&
      (listingChanged || selectedTaskChanged ||
        batch.entities.some((change) => change.key.startsWith(taskPrefix)))
    ) sessions.add(scope.selected);
    const sessionChanges = reconcileSessions(
      sessions,
      entries(),
      scope.selected,
    );
    Object.assign(entities, sessionChanges.entities);
    remove.push(...sessionChanges.remove);
    const nextSelection = selectedSessionMeta(o.states, scope);
    let selection: EntitySelectionFrame | undefined;
    if (
      !sameSelectionMeta(deliveredSelectionMeta, nextSelection) ||
      (scope.selected !== undefined && sessions.has(scope.selected))
    ) {
      deliveredSelectionMeta = nextSelection;
      selection = nextSelection;
    }
    // Task projection can scan the scope's catalog, so it runs only when a
    // task itself changed, never for every publication.
    const taskOps = listingChanged ||
        batch.publications.some((change) => change.taskID !== undefined)
      ? reconcileTasks()
      : [];
    emitOps([...bulkOps, ...sessionChanges.markOps, ...taskOps]);
    emitEntities({
      entityRevision: batch.entityRevision,
      entities,
      remove,
      live: true,
      selection,
    });
  };
  o.publications.add(publish);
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
      if (!o.views.has(id)) return;
      // Publish queued live changes before reading known admission facts.
      o.flush();
      // Facts for newly leased rows are known state, not new events.
      const scope = view(), leased = entries(), selected = scope.selected;
      const selectionChanged = selected !== deliveredSelection;
      if (selectionChanged) {
        if (deliveredSelection) ids.add(deliveredSelection);
        if (selected) ids.add(selected);
        deliveredSelection = selected;
      }
      if (whole) {
        for (const leasedID of deliveredLease) ids.add(leasedID);
        for (const leasedID of leased) ids.add(leasedID);
      }
      const selectedTaskChanged =
        selectedTaskOf(scope) !== deliveredSelectedTask;
      if (selected && selectedTaskChanged) ids.add(selected);
      const sessionChanges = reconcileSessions(ids, leased, selected);
      const taskStateChanges =
        whole || tasksOnly || selectionChanged || selectedTaskChanged
          ? reconcileTaskStates()
          : undefined;
      const entities: Record<string, EntityState> = {
        ...sessionChanges.entities,
        ...(taskStateChanges?.entities ?? {}),
      };
      const remove = [
        ...sessionChanges.remove,
        ...(taskStateChanges?.remove ?? []),
      ];
      const nextSelection = selectedSessionMeta(o.states, scope);
      let selection: EntitySelectionFrame | undefined;
      if (
        selectionChanged ||
        !sameSelectionMeta(deliveredSelectionMeta, nextSelection)
      ) {
        deliveredSelectionMeta = nextSelection;
        selection = nextSelection;
      }
      emitOps(sessionChanges.markOps, true);
      if (whole || tasksOnly) emitOps(reconcileTasks());
      emitEntities({
        entityRevision: o.entityRevision(),
        entities,
        remove,
        selection,
      });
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
    const directory = o.directory(view());
    queueMicrotask(() => {
      rowsScheduled = false;
      if (
        directory && o.views.has(id) &&
        directory === o.directory(view())
      ) {
        emit({ t: "sessions.changed", directory });
      }
    });
  };
  const stopRows = o.index.observe((entry, previous, delta) => {
    if (delta) return;
    const directory = o.directory(view());
    const scopes = o.summaries.values.get(directory ?? "")?.scopes ??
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
  const stopRemoval = o.index.observeDeparture(() => {
    topologyChanged();
    rowsChanged();
  });
  // Cached page structures carry task ownership too. Reproject a demanded
  // page after membership changes, through the existing list resource owner.
  const stopTasks = o.tasks.listen(rowsChanged);
  const hydrator = createInboxViewHydrator(
    (scope, signal) =>
      hydrateInboxViewMetadata(scope, {
        index: o.index,
        keys: o.keys(scope),
        hydrate: o.hydrate,
      }, signal),
    o.onHydrationError,
  );
  return {
    entriesChanged,
    // A view change re-projects tasks; rows it admits arrive as frames.
    // On same-directory view updates (where inboxSnapshot is skipped), emit
    // the updated selection + session/task entities on inbox.entities and
    // schedule metadata hydration directly.
    viewChanged: () => {
      if (delivered) {
        const scope = view();
        if (
          scope.directory === deliveredDirectory &&
          scope.epoch !== deliveredEpoch
        ) {
          deliveredEpoch = scope.epoch;
          const nextSelection = selectedSessionMeta(o.states, scope);
          const selectedChanged = scope.selected !== deliveredSelection;
          const selectedTaskChanged =
            selectedTaskOf(scope) !== deliveredSelectedTask;
          const metaChanged = !sameSelectionMeta(
            deliveredSelectionMeta,
            nextSelection,
          );
          if (selectedChanged || selectedTaskChanged || metaChanged) {
            const ids = new Set<string>();
            if (deliveredSelection) ids.add(deliveredSelection);
            if (scope.selected) ids.add(scope.selected);
            deliveredSelection = scope.selected;
            deliveredSelectionMeta = nextSelection;
            const sessionChanges = reconcileSessions(
              ids,
              entries(),
              scope.selected,
            );
            const taskStateChanges = selectedTaskChanged
              ? reconcileTaskStates()
              : undefined;
            emitOps(sessionChanges.markOps, true);
            emitEntities({
              entityRevision: o.entityRevision(),
              entities: {
                ...sessionChanges.entities,
                ...(taskStateChanges?.entities ?? {}),
              },
              remove: [
                ...sessionChanges.remove,
                ...(taskStateChanges?.remove ?? []),
              ],
              selection: nextSelection,
            });
          }
          void hydrator.schedule(scope);
        }
      }
      topologyChanged();
    },
    snapshot: (signal) => {
      signal?.throwIfAborted();
      const scope = view();
      const value = baseline();
      void hydrator.schedule(scope, signal);
      return Promise.resolve({ t: "inbox.snapshot" as const, ...value });
    },
    inboxSnapshot: (signal, publish) => {
      signal.throwIfAborted();
      const scope = view();
      const value = baseline();
      emitEntities({
        baseline: true,
        entityRevision: value.entityRevision ?? o.entityRevision(),
        entities: stripSelectionDecoration(value.inbox.entities),
        selection: deliveredSelectionMeta,
      });
      publish(o.socketSnapshot(value));
      void hydrator.schedule(scope, signal);
      return Promise.resolve();
    },
    listen: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: () => {
      hydrator.abort();
      delivered = undefined;
      deliveredSelection = undefined;
      deliveredSelectionMeta = undefined;
      deliveredSelectedTask = undefined;
      deliveredDirectory = undefined;
      deliveredEpoch = -1;
      deliveredLease.clear();
      deliveredTasks.clear();
      deliveredTaskStates.clear();
      stop();
      o.publications.delete(publish);
      stopRows();
      stopRemoval();
      stopTasks();
      listeners.clear();
      o.views.delete(id);
      o.taskScopes.delete(id);
    },
  };
}
