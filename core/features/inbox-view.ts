// SPDX-License-Identifier: LGPL-3.0-only
import {
  entityHasActiveLamp,
  entityKey,
  entityRetainsTranscript,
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

import type { InboxPublication } from "./inbox-publication.ts";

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
    ...o.keys ?? [],
    ...view.crumbs,
    ...view.rows,
    ...(view.selected ? [view.selected] : []),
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
  changes: readonly InboxPublication[],
  deliveredTaskStates: Map<string, EntityState>,
  o: {
    isPublishedTask(key: string): boolean;
    isListedTask(id: string): boolean;
    hasState(key: string): boolean;
  },
): InboxOp[] {
  const ops: InboxOp[] = [];
  const taskPrefix = entityKey("task", "");
  for (const { value } of changes) {
    if (value.op === "entity.upsert" && value.value.kind === "task") {
      const key = entityKey("task", value.value.id);
      if (o.isPublishedTask(key) || o.isListedTask(value.value.id)) {
        deliveredTaskStates.set(key, value.value);
        ops.push(value);
      } else if (deliveredTaskStates.delete(key)) {
        ops.push({ op: "entity.remove", key });
      }
      continue;
    }
    if (value.op === "entity.remove" && value.key.startsWith(taskPrefix)) {
      const id = value.key.slice(taskPrefix.length);
      if (
        (!o.isListedTask(id) || !o.hasState(value.key)) &&
        deliveredTaskStates.delete(value.key)
      ) {
        ops.push(value);
      }
    }
  }
  return ops;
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

/** Select active aggregate and task lamps from the same cut as the baseline. */
export function selectStartupLampEntities(
  entities: Readonly<Record<string, EntityState>> | undefined,
): Record<string, EntityState> {
  return Object.fromEntries(
    Object.entries(entities ?? {}).filter(([, value]) =>
      value.kind !== "session" && entityHasActiveLamp(value)
    ),
  );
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
    publications: Set<(changes: readonly InboxPublication[]) => void>;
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
  function sessionForView(
    id: string,
    selected?: string,
  ): EntityState | undefined {
    const value = o.states.get(entityKey("session", id));
    return value && id === selected
      ? selectedSessionEntity(o.states, value)
      : value;
  }
  o.taskScopes.set(id, view);
  const listeners = new Set<(frame: ServerFrame) => void>();
  let revision = 0;
  let deliveredTasks = new Map<string, TaskRecord>();
  let deliveredTaskStates = new Map<string, EntityState>();
  let deliveredListing = o.states.listingRevision;
  let deliveredSelectedTask: string | undefined;
  const selectedTaskOf = (scope: ViewLease): string | undefined =>
    scope.selected ? o.states.taskOf(scope.selected) : undefined;
  const reconcileTaskStates = (): InboxOp[] => {
    if (!delivered) return [];
    const ops: InboxOp[] = [], next = new Map<string, EntityState>();
    const scope = view();
    const selectedTask = selectedTaskOf(scope);
    const keys = new Set<string>(o.publishedTaskKeys());
    for (const id of o.listedTasks(scope)) keys.add(entityKey("task", id));
    if (selectedTask) keys.add(entityKey("task", selectedTask));
    for (const key of keys) {
      const value = o.states.get(key);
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
    deliveredListing = o.states.listingRevision;
    deliveredSelectedTask = selectedTask;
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
  let deliveredDirectory: string | undefined;
  let deliveredEpoch = -1;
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
      const entity = sessionForView(id, view().selected);
      const current: Facts = {
        seen: inView ? o.seen(id) : undefined,
        finish: inView ? o.finish(id) : undefined,
        entity: inView || entityRetainsTranscript(entity) ? entity : undefined,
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
    const scope = view(), directory = o.directory(scope);
    const tasks = new Map(
      (directory ? o.projectTasks(directory, entries()) : []).map((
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
  const emitSelected = (scope: ViewLease) => {
    if (!scope.selected) return;
    emit({
      t: "inbox.selectedEntity",
      epoch: scope.epoch,
      generation: o.generation(),
      entityRevision: o.entityRevision(),
      sessionID: scope.selected,
      value: sessionForView(scope.selected, scope.selected) ?? null,
    });
  };
  const emitLamps = (scope: ViewLease, value: InboxBaseline) => {
    const entities = selectStartupLampEntities(value.inbox.entities);
    if (!Object.keys(entities).length) return;
    emit({
      t: "inbox.lamps",
      epoch: scope.epoch,
      generation: value.generation,
      entityRevision: value.entityRevision ?? o.entityRevision(),
      entities,
    });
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
      entityRevision: o.entityRevision(),
      ...(admitted ? { admitted: true as const } : {}),
    });
  };
  const baseline = (): InboxBaseline => {
    o.flush();
    const scope = view(), leased = entries(), inbox = o.get(scope, leased);
    deliveredTasks = new Map(
      inbox.tasks.map((task) => [task.id, structuredClone(task)]),
    );
    deliveredTaskStates = new Map(
      Object.entries(inbox.entities ?? {}).filter(([, value]) =>
        value.kind === "task"
      ),
    );
    deliveredListing = o.states.listingRevision;
    deliveredSelectedTask = selectedTaskOf(scope);
    deliveredLease.clear();
    for (const id of leased) deliveredLease.add(id);
    deliveredSelection = scope.selected;
    deliveredDirectory = scope.directory;
    deliveredEpoch = scope.epoch;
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
      generation: o.generation(),
      revision,
      epoch: view().epoch,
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
    if (frame.t !== "inbox.patch") emit(frame);
  });
  const publish = (changes: readonly InboxPublication[]) => {
    if (!delivered) return;
    const scope = view(),
      directory = o.directory(scope);
    const ops = changes.filter((change) =>
      change.sessionID === undefined && change.taskID === undefined
    )
      .filter((change) =>
        change.directory !== undefined
          ? directory !== undefined &&
            (o.summaries.values.get(directory)?.scopes ?? [directory])
              .includes(change.directory)
          : true
      ).map((change) => change.value).filter((op) =>
        !(op.op === "entity.upsert" && op.value.kind === "task") &&
        !(op.op === "entity.remove" &&
          op.key.startsWith(entityKey("task", "")))
      );
    const selectedTask = selectedTaskOf(scope);
    const listingChanged = deliveredListing !== o.states.listingRevision;
    const selectedTaskChanged = selectedTask !== deliveredSelectedTask;
    if (!listingChanged && !selectedTaskChanged) {
      let listed: Set<string> | undefined;
      ops.push(
        ...projectTaskEntityChanges(changes, deliveredTaskStates, {
          isPublishedTask: o.isPublishedTask,
          isListedTask: (taskID) => {
            if (taskID === selectedTask) return true;
            listed ??= new Set(o.listedTasks(scope));
            return listed.has(taskID);
          },
          hasState: (key) => o.states.get(key) !== undefined,
        }),
      );
    }
    const sessions = new Set(
      changes.flatMap((change) =>
        change.sessionID === undefined ? [] : [change.sessionID]
      ),
    );
    if (
      scope.selected &&
      (listingChanged || selectedTaskChanged ||
        changes.some(({ value }) =>
          value.op === "entity.upsert" && value.value.kind === "task" ||
          value.op === "entity.remove" && value.key.startsWith("task:")
        ))
    ) sessions.add(scope.selected);
    if (scope.selected && sessions.has(scope.selected)) emitSelected(scope);
    // Task projection can scan the scope's catalog, so it runs only when a
    // task itself changed, never for every publication.
    emitOps([
      ...ops,
      ...reconcileSessions(sessions, entries()),
      ...(listingChanged ||
          changes.some((change) => change.taskID !== undefined)
        ? reconcileTasks()
        : []),
      ...(listingChanged || selectedTaskChanged ? reconcileTaskStates() : []),
    ]);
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
        for (const id of deliveredLease) ids.add(id);
        for (const id of leased) ids.add(id);
      }
      const selectedTaskChanged =
        selectedTaskOf(scope) !== deliveredSelectedTask;
      if (selected && selectedTaskChanged) ids.add(selected);
      emitOps(reconcileSessions(ids, leased), true);
      if (whole || tasksOnly || selectionChanged || selectedTaskChanged) {
        emitOps([
          ...(whole || tasksOnly ? reconcileTasks() : []),
          ...reconcileTaskStates(),
        ]);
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
    // the updated selected entity and schedule metadata hydration directly.
    viewChanged: () => {
      if (delivered) {
        const scope = view();
        if (
          scope.directory === deliveredDirectory &&
          scope.epoch !== deliveredEpoch
        ) {
          deliveredEpoch = scope.epoch;
          emitSelected(scope);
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
      emitSelected(scope);
      emitLamps(scope, value);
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
      deliveredSelectedTask = undefined;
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
