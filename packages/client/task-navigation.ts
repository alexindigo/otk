// SPDX-License-Identifier: LGPL-3.0-only
import {
  entityKey,
  type EntityLamp,
  entityRequiresVisibility,
  sessionAncestors,
  type SessionHierarchyNode,
  type TaskRecord,
} from "@otk/protocol";
import type { CatalogState } from "./catalog-resource.ts";
import type { ReadState } from "./collection-state.ts";
import {
  DEFAULT_SESSION_MAP_FILTERS,
  projectSessionMap,
  sessionMapClosed,
  type SessionMapFilters,
  sessionMapRows,
  type SessionMapSession,
} from "./tabs.ts";
import {
  type EntityStateStore,
  entityWorking,
  sessionEvidence,
} from "./entity-state.ts";
import type { OpenedMark } from "./inbox.ts";
import type { ProjectSelection } from "./project-navigation.ts";
import { equalRecordContent, reconcileKeyed } from "./reconcile-keyed.ts";
import { sessionTitle } from "./session-title.ts";
import { createState, type StateFactory } from "./state.ts";
import type { TrailCrumb, TrailModel } from "./task-breadcrumbs.ts";

export type TaskLocation =
  & ProjectSelection
  & (
    | { kind: "task"; taskID: string; member?: string }
    | { kind: "discovered"; member?: string }
    | { kind: "project"; member?: string }
  );
export type CreateSessionIntent =
  & ProjectSelection
  & { instance?: string; slot?: string }
  & (
    | { kind: "task"; taskID: string }
    | { kind: "new-task"; draftID: string; name: string }
    | { kind: "project" }
  );

/** Connected instances belonging to a placed profile, in roster order. */
export function placeDraftInstances(
  profile: string | undefined,
  instances: readonly import("@otk/protocol").HarnessInstance[],
): import("@otk/protocol").HarnessInstance[] {
  if (!profile) return [];
  return instances.filter(function connectedHere(target) {
    return target.status === "connected" &&
      (target.place ?? target.profileID ?? target.id) === profile;
  });
}

export function pendingCreationKey(target: CreateSessionIntent): string {
  return JSON.stringify([
    target.sidecarId,
    target.directory,
    target.kind === "task"
      ? ["task", target.taskID]
      : target.kind === "new-task"
      ? ["new-task", target.draftID]
      : "project",
  ]);
}

export type DraftCreateParamsResult =
  | {
    ok: true;
    params: import("@otk/protocol").RpcParams<"tasks.createSession">;
    waitForContainer: boolean;
  }
  | { ok: false; reason: string };

/** Build exact XOR `tasks.createSession` params for a draft Send with live
 * place resolution and zero Host fallback (Contract A14). */
export function buildDraftCreateParams(input: {
  target: CreateSessionIntent;
  slot?: string;
  correlationKey?: string;
  permissionAuto?: boolean;
  execution?: {
    desired: import("@otk/protocol").DesiredExecution;
    running?: boolean;
  };
  hostSlots?: readonly string[];
  containerSlots?: readonly string[];
}): DraftCreateParamsResult {
  const {
    target,
    slot,
    correlationKey,
    permissionAuto,
    execution,
    hostSlots,
    containerSlots,
  } = input;
  const choice = typeof permissionAuto === "boolean" ? { permissionAuto } : {};
  const destination:
    | { taskID: string }
    | { directory: string; name?: string } = target.kind === "task"
      ? { taskID: target.taskID }
      : target.kind === "new-task"
      ? { directory: target.directory, name: target.name }
      : { directory: target.directory };

  if (execution?.desired.mode === "container") {
    const running = !!execution.running;
    if (
      running && slot !== undefined && containerSlots !== undefined &&
      !containerSlots.includes(slot)
    ) {
      return {
        ok: false,
        reason: "The selected adapter is not available right now.",
      };
    }
    return {
      ok: true,
      waitForContainer: !running,
      params: {
        ...destination,
        ...(!running ? { waitFor: execution.desired } : {}),
        ...(slot !== undefined ? { slot } : {}),
        ...(correlationKey !== undefined ? { correlationKey } : {}),
        ...choice,
      },
    };
  }

  // Host projects never accept an explicit `instance` and never fall back when
  // the chosen adapter slot is absent on Host.
  if (
    slot !== undefined && hostSlots !== undefined && !hostSlots.includes(slot)
  ) {
    return {
      ok: false,
      reason: "The selected adapter is not available right now.",
    };
  }
  return {
    ok: true,
    waitForContainer: false,
    params: {
      ...destination,
      ...(slot !== undefined ? { slot } : {}),
      ...(correlationKey !== undefined ? { correlationKey } : {}),
      ...choice,
    },
  };
}
export function sessionCreationOffer(
  intent: CreateSessionIntent,
): { intent: CreateSessionIntent; label: string } {
  return {
    intent,
    label: intent.kind === "task"
      ? "New session in this task"
      : "New session in this project",
  };
}
export interface TaskMember {
  id: string;
  title: string;
  lamp: EntityLamp;
  dependencies?: number;
  unsentDrafts?: number;
  required: boolean;
  waiting?: {
    kind: "pending";
    phase: PendingTaskMember["phase"];
    creation: PendingCreationTarget;
  };
}
export interface PendingTaskMember {
  id: string;
  target: CreateSessionIntent;
  label: string;
  profile?: string;
  phase: "draft" | "creating" | "waiting" | "pending" | "failed" | "ready";
  reason?: string;
  /** Optional display name for a client-side draft tab (New task `+`). */
  name?: string;
  /** Selected adapter slot kind (never a raw instanceID). */
  slot?: string;
  /** A local draft choice; absence uses the native project's setting. */
  permissionAuto?: boolean;
  correlationKey?: string;
  requestRef?: string;
  messageID?: string;
}
/** A local creation intent, never a session selection or URL. */
export interface PendingCreationTarget {
  readonly sidecarId: string;
  readonly creationKey: string;
  readonly pendingID: PendingTaskMember["id"];
}

interface CrumbFace {
  readonly title: string;
  readonly lamp: EntityLamp;
  readonly dependencies?: number;
  readonly unsentDrafts?: number;
  readonly current: boolean;
  readonly required: boolean;
  readonly childOfPrevious: boolean;
}

export interface SessionCrumb extends CrumbFace {
  readonly key: string;
  readonly sessionID: string;
  readonly depth: number;
  readonly helper: boolean;
  readonly activePath: boolean;
  readonly kind: "member" | "ancestor" | "helper";
  readonly actions: {
    readonly sidecarId: string;
    readonly directory: string;
    readonly retry?: { attempt: number; message?: string; next?: number };
  };
}

export interface WaitingCrumb extends CrumbFace {
  readonly key: string;
  readonly waiting: NonNullable<TaskMember["waiting"]>;
}

export type CrumbRowItem = SessionCrumb | WaitingCrumb;
type UnlinkedCrumb = Omit<SessionCrumb, "childOfPrevious"> | WaitingCrumb;

/** Link adjacent projected sessions, not the component or the selected path. */
function linkCrumbRow(
  items: readonly UnlinkedCrumb[],
  parentOf: (id: string) => string | undefined,
): CrumbRowItem[] {
  return items.map((item, at) => {
    if ("waiting" in item) return item;
    const previous = items[at - 1];
    return {
      ...item,
      childOfPrevious: !!previous && "sessionID" in previous &&
        parentOf(item.sessionID) === previous.sessionID,
    };
  });
}

export interface TaskNavigationView {
  task?: TaskRecord;
  crumbs: readonly CrumbRowItem[];
  visibleCrumbs(keys: readonly string[]): readonly CrumbRowItem[];
  members: readonly TaskMember[];
  /** The position at which to render the active ancestry or creation. */
  selected?: string;
  follow?: TaskLocation;
  pending?: PendingTaskMember;
}

export const emptyTaskNavigation: TaskNavigationView = {
  members: [],
  crumbs: [],
  visibleCrumbs: () => [],
};

export type TaskHomeOutcome =
  | { kind: "unselected" }
  | { kind: "member"; sessionID: string }
  | {
    kind: "map";
    task: TaskRecord;
    sessions: ReadState<SessionMapSession[]>;
    empty: boolean;
  };

/** A selected all-closed task is a task home, never an unselected project.
 * Retain helpers as branch context; the shared projection owns visibility.
 * Counts and rows borrow last-known attention even while the link is stale. */
export function taskHomeOutcome(
  task: TaskRecord | undefined,
  openedMembers: readonly Pick<TaskMember, "id">[],
  allMembers: CatalogState<readonly SessionMapSession[]>,
  opened?: Pick<ReadonlyMap<string, unknown>, "has">,
  entities?: Pick<EntityStateStore, "get">,
): TaskHomeOutcome {
  if (!task) return { kind: "unselected" };
  if (openedMembers.length) {
    return { kind: "member", sessionID: openedMembers[0].id };
  }
  const value = allMembers.value?.filter((session) =>
    !session.deleted &&
    (session.hierarchy?.membership?.kind === "assigned"
      ? session.hierarchy.membership.taskID === task.id
      : task.sessions.includes(session.id))
  ).map((session) => ({
    ...session,
    opened: opened ? opened.has(session.id) : session.opened ?? false,
    active: entities
      ? entityRequiresVisibility(entities.get(entityKey("session", session.id)))
      : session.active,
  }));
  const sessions: ReadState<SessionMapSession[]> = allMembers.tag === "failed"
    ? { tag: "failed", cause: allMembers.cause, value }
    : allMembers.tag === "unsupported"
    ? { tag: "unsupported" }
    : allMembers.tag !== "ready"
    ? { tag: "loading", value, ...(value ? { refreshing: true } : {}) }
    : { tag: value?.length ? "ready" : "empty", value: value ?? [] };
  return {
    kind: "map",
    task,
    sessions,
    empty: value !== undefined &&
      !value.some((session) => !session.parentID && session.opened),
  };
}

/** One explicit Map Open owns both admission and optional unarchive. A refused
 * navigation must never mutate a session's archive state. */
export async function openSessionMapSession(
  session: Pick<SessionMapSession, "id" | "archived">,
  actions: {
    open(id: string): Promise<unknown>;
    unarchive(id: string): Promise<unknown>;
  },
): Promise<boolean> {
  const opened = await actions.open(session.id);
  if (opened === true && session.archived) await actions.unarchive(session.id);
  return opened === true;
}

/** Task Map rows are root offers, not a second task/member store. */
export function taskMapRows(
  task: TaskRecord,
  sessions: readonly SessionMapSession[],
  query = "",
  filters: SessionMapFilters = DEFAULT_SESSION_MAP_FILTERS,
): import("@otk/protocol").SessionListRow[] {
  const project = { directory: task.directory };
  const rows = sessionMapRows(
    project,
    projectSessionMap(project, [task], sessions, filters),
    query,
  );
  return rows
    .filter((row) => row.role !== "task")
    .map((row) =>
      row.kind === "heading"
        ? {
          ...row,
          title: row.group === "map-history"
            ? "Session history"
            : "Open sessions",
          count: rows
            .filter((item) =>
              item.kind === "session" && item.depth === 0 &&
              (row.group === "map-history"
                ? item.group === "map-history"
                : item.group === task.id)
            ).length,
        }
        : { ...row, taskTitle: undefined }
    );
}

export function taskMapReadout(
  outcome: TaskHomeOutcome,
  query = "",
  retry?: () => Promise<void>,
  filters: SessionMapFilters = { showClosed: true, showSubsessions: false },
): ReadState<import("@otk/protocol").SessionListRow[]> {
  if (outcome.kind !== "map") return { tag: "loading" };
  const read = outcome.sessions;
  const value = read.value &&
    taskMapRows(outcome.task, read.value, query, filters);
  if (read.tag === "unsupported") return read;
  if (read.tag === "failed") {
    return {
      ...read,
      value,
      cause: {
        ...read.cause,
        ...(retry ? { action: { label: "Retry", run: retry } } : {}),
      },
    };
  }
  if (read.tag === "loading") return { ...read, value };
  return { tag: value?.length ? "ready" : "empty", value: value ?? [] };
}

/** One face for a session offer, shared by both Map modes. */
export function sessionMapFace(
  session?: Pick<SessionMapSession, "opened" | "archived" | "active">,
): {
  status: string;
  action: string;
} {
  return {
    status: session?.archived
      ? "Archived"
      : session && sessionMapClosed(session)
      ? "Closed"
      : "",
    action: session && sessionMapClosed(session) ? "Reopen" : "Open",
  };
}
export interface TaskNavigation {
  /** Task chrome supplies the D67 path owned by its tabs model. */
  current(activePath?: TrailModel["path"]): TaskNavigationView;
  follow(): TaskLocation | undefined;
  accept(location?: TaskLocation): void;
  waiting(
    target: CreateSessionIntent,
    value?: PendingTaskMember,
    select?: boolean,
  ): void;
  selectWaiting(id?: string): void;
  selectedWaiting(): PendingTaskMember | undefined;
  allWaiting?(): readonly PendingTaskMember[];
  draftTabs?(project: ProjectSelection): readonly PendingTaskMember[];
  creation(project?: ProjectSelection): CreateSessionIntent | undefined;
}
/** Every task root whose published entity requires visibility must appear in
 * the strip even if its tab was closed, so a coloured task lamp always has a
 * reachable tab that can acknowledge it. */
export function requiredTaskRootIDs(
  sessions: readonly string[],
  entities: Pick<EntityStateStore, "get"> | undefined,
  excluded: ReadonlySet<string>,
): string[] {
  if (!entities) return [];
  return sessions.filter((id) =>
    !excluded.has(id) &&
    entityRequiresVisibility(entities.get(entityKey("session", id)))
  );
}

/** Keep the accepted task route session on the active path even while index
 * metadata or trail ancestry is still catching up (e.g. right after fork or
 * on a cached reload). */
export function resolveActiveTaskPath(input: {
  activePath: readonly TrailCrumb[];
  routeID?: string;
  opened: ReadonlyMap<string, OpenedMark>;
  hasTask: boolean;
  locationKind?: TaskLocation["kind"];
  parentOf(id: string): string | undefined;
}): TrailCrumb[] {
  const { activePath, routeID, opened, hasTask, locationKind, parentOf } =
    input;
  const filtered = hasTask
    ? activePath.filter(({ id }) => id === routeID || opened.has(id))
    : [...activePath];
  const includeRoute = hasTask || locationKind === "discovered";
  if (!includeRoute || !routeID || filtered.some(({ id }) => id === routeID)) {
    return filtered;
  }
  const ancestors = sessionAncestors(
    routeID,
    (key) => ({ parentID: parentOf(key) }),
  ).toReversed();
  const chain: TrailCrumb[] = [];
  for (let depth = 0; depth < ancestors.length; depth++) {
    const id = ancestors[depth];
    if (
      (!hasTask || opened.has(id)) &&
      !filtered.some((item) => item.id === id)
    ) {
      chain.push({
        id,
        kind: depth > 0 ? "helper" : "member",
        helper: depth > 0,
        depth,
        status: "none",
      });
    }
  }
  chain.push({
    id: routeID,
    kind: ancestors.length > 0 ? "helper" : "member",
    helper: ancestors.length > 0,
    depth: ancestors.length,
    status: "none",
  });
  return [...filtered, ...chain];
}

/** Resolve the active route's root anchor and ordered task anchors so an
 * accepted task member stays in the task's crumb strip even before the
 * client's TaskRecord.sessions catches up. */
export function resolveTaskAnchors(input: {
  taskSessions: readonly string[];
  routeID?: string;
  entryRootID?: string;
}): { activeRoot?: string; anchors: string[] } {
  const { taskSessions, routeID, entryRootID } = input;
  const activeRoot = routeID
    ? (taskSessions.includes(routeID) ? routeID : entryRootID ?? routeID)
    : undefined;
  const anchors = activeRoot && !taskSessions.includes(activeRoot)
    ? [...taskSessions, activeRoot]
    : [...taskSessions];
  return { activeRoot, anchors };
}

/** Fallback session metadata when the index has not leased the project yet. */
export interface TaskSessionFallback {
  readonly title?: string;
  readonly parentID?: string;
  readonly directory?: string;
  readonly rootID?: string;
}

export function createTaskNavigation(
  tasks: (project: ProjectSelection, id: string) => TaskRecord | undefined,
  factory: StateFactory = createState,
  sources?: {
    entry(project: ProjectSelection, id: string):
      | {
        title: string;
        parentID?: string;
        directory?: string;
        hierarchy?: Pick<SessionHierarchyNode, "rootID">;
      }
      | undefined;
    /** Cached or session-fact fallback before the index leases this project. */
    record?(
      project: ProjectSelection,
      id: string,
    ): TaskSessionFallback | undefined;
    /** Names a session that has no metadata entry yet. */
    title?(project: ProjectSelection, id: string): string | undefined;
    entities(project: ProjectSelection): EntityStateStore;
    opened?(project: ProjectSelection): ReadonlyMap<string, OpenedMark>;
  },
): TaskNavigation {
  const route = factory<
    {
      location?: TaskLocation;
      waiting: Partial<Record<string, PendingTaskMember>>;
      selectedWaiting?: string;
    }
  >({ waiting: {} });
  const follow = () => route.state.location;
  const taskAt = (location?: TaskLocation) =>
    location?.kind === "task" ? tasks(location, location.taskID) : undefined;
  const waitingAt = (location?: TaskLocation, task?: TaskRecord) => {
    if (!location || location.kind === "discovered") return undefined;
    const selectedID = route.state.selectedWaiting;
    if (selectedID) {
      for (const entry of Object.values(route.state.waiting)) {
        if (
          entry && entry.id === selectedID &&
          entry.target.sidecarId === location.sidecarId &&
          entry.target.directory === (task?.directory ?? location.directory)
        ) {
          return entry;
        }
      }
    }
    return route.state.waiting[
      pendingCreationKey({
        ...location,
        directory: task?.directory ?? location.directory,
      })
    ];
  };
  const selectedWaiting = (pending?: PendingTaskMember) =>
    pending && pending.id === route.state.selectedWaiting ? pending : undefined;
  let published = emptyTaskNavigation;
  let publishedParents: [string, string | undefined][] = [];
  const current = (activePath: TrailModel["path"] = []): TaskNavigationView => {
    const location = follow();
    const task = taskAt(location);
    const pending = waitingAt(location, task);
    const selected = selectedWaiting(pending);
    const entities = location ? sources?.entities(location) : undefined;
    const stale = entities?.isStale;
    const pendingEntity = pending && pending.phase === "draft" && !stale
      ? entities?.get(entityKey("session", pending.id))
      : undefined;
    const pendingRow: TaskMember[] = pending
      ? [{
        id: pending.id,
        title: "New session",
        lamp: { state: pendingEntity?.state ?? "none" },
        dependencies: pendingEntity?.dependencies,
        unsentDrafts: pendingEntity?.unsentDrafts,
        required: true,
        waiting: {
          kind: "pending",
          phase: pending.phase,
          creation: {
            sidecarId: pending.target.sidecarId,
            creationKey: pendingCreationKey(pending.target),
            pendingID: pending.id,
          },
        },
      }]
      : [];
    if (!location || location.kind === "task" && !task) {
      if (
        published.crumbs.length || published.task ||
        !equalRecordContent(published.follow, location)
      ) {
        publishedParents = [];
        published = location
          ? { ...emptyTaskNavigation, follow: location }
          : emptyTaskNavigation;
      }
      return published;
    }
    const entry = (id: string) => sources?.entry(location, id);
    const record = (id: string) => sources?.record?.(location, id);
    const routeID = location.member;
    const parentOfMetadata = (id: string) =>
      entry(id)?.parentID ?? record(id)?.parentID;
    const rootOf = (id: string) =>
      entry(id)?.hierarchy?.rootID ?? record(id)?.rootID ??
        sessionAncestors(
          id,
          (key) => ({ parentID: parentOfMetadata(key) }),
        ).at(-1);
    const { activeRoot, anchors } = task
      ? resolveTaskAnchors({
        taskSessions: task.sessions,
        routeID,
        entryRootID: routeID ? rootOf(routeID) : undefined,
      })
      : {
        activeRoot: routeID && rootOf(routeID),
        anchors: undefined,
      };
    const rooted = new Map<string, (OpenedMark & { id: string })[]>(
      anchors?.map((id) => [id, []]),
    );
    const opened = sources?.opened?.(location) ?? new Map(
      [...entities?.values() ?? []].flatMap((value) =>
        value.kind === "session" && value.opened
          ? [[value.id, { openedAt: value.openedAt } satisfies OpenedMark]]
          : []
      ),
    );
    const path = resolveActiveTaskPath({
      activePath,
      routeID,
      opened,
      hasTask: !!task,
      locationKind: location.kind,
      parentOf: parentOfMetadata,
    });
    const pathSlot = path[0]?.id;
    const onPath = new Set(path.map(({ id }) => id));
    const shown = new Set(onPath);
    for (const [id, mark] of opened) {
      if (onPath.has(id)) continue;
      const owner = rooted.has(id) ? id : rootOf(id);
      if (owner) {
        rooted.get(owner)?.push({ id, ...mark });
        shown.add(id);
      }
    }
    if (task) {
      for (const id of requiredTaskRootIDs(task.sessions, entities, shown)) {
        rooted.get(id)?.push({ id });
        shown.add(id);
      }
    }
    const member = (id: string): TaskMember => {
      // Retain last-known attention for fitting across a disconnected gap;
      // do not paint a live lamp while the replica is stale.
      const entity = entities?.get(entityKey("session", id));
      const state = stale ? "none" : entity?.state ?? "none";
      const working = !stale && entityWorking(entity);
      return {
        id,
        title: sessionTitle(
          id,
          entry(id)?.title ?? record(id)?.title ??
            sources?.title?.(location, id),
        ),
        lamp: working ? { state, working: true } : { state },
        dependencies: stale ? undefined : entity?.dependencies,
        unsentDrafts: stale ? undefined : entity?.unsentDrafts,
        required: entityRequiresVisibility(entity),
      };
    };
    const parents = new Map<string, string | undefined>();
    const session = (id: string, pathItem?: TrailCrumb): UnlinkedCrumb => {
      const metadata = entry(id);
      const fallback = record(id);
      const parentID = metadata?.parentID ?? fallback?.parentID;
      const key = entityKey("session", id);
      const { title, lamp, dependencies, unsentDrafts, required } = member(id);
      parents.set(id, parentID);
      return {
        key: id,
        sessionID: id,
        title,
        lamp,
        dependencies,
        unsentDrafts,
        required: !!pathItem || required,
        current: id === routeID && !selected,
        depth: pathItem?.depth ??
          sessionAncestors(id, (key) => ({
            parentID: entry(key)?.parentID ?? record(key)?.parentID,
          })).length,
        helper: pathItem?.helper ?? !!parentID,
        kind: pathItem?.kind ?? (parentID ? "helper" : "member"),
        activePath: !!pathItem,
        actions: {
          sidecarId: location.sidecarId,
          directory: metadata?.directory ?? fallback?.directory ??
            location.directory,
          retry: entities && sessionEvidence(entities, key)?.retry,
        },
      };
    };
    const sessions = anchors?.flatMap((anchor) => {
      const rest = rooted.get(anchor)!.sort((a, b) =>
        Number(b.id === anchor) - Number(a.id === anchor) ||
        (a.pendingOrder ?? 0) - (b.pendingOrder ?? 0) ||
        (a.openedAt ?? -1) - (b.openedAt ?? -1) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      );
      return [
        ...(anchor === activeRoot
          ? path.map((item) => session(item.id, item))
          : []),
        ...rest.map(({ id }) => session(id)),
      ];
    }) ?? path.map((item) => session(item.id, item));
    const rows = [
      ...sessions,
      ...pendingRow.map((
        { id, waiting, title, lamp, dependencies, unsentDrafts },
      ): WaitingCrumb => ({
        key: id,
        title,
        lamp,
        dependencies,
        unsentDrafts,
        required: true,
        current: id === selected?.id,
        childOfPrevious: false,
        waiting: waiting!,
      })),
    ];
    const parentOf = (id: string) => parents.get(id);
    const crumbs = reconcileKeyed(
      published.crumbs,
      linkCrumbRow(rows, parentOf),
      (row) => row.key,
    );
    // Compatibility for the old renderer until it switches to the flat list.
    const members = task
      ? sessions.flatMap((row): TaskMember[] => {
        if (
          !("sessionID" in row) || row.activePath && row.sessionID !== pathSlot
        ) {
          return [];
        }
        const { sessionID: id, title, lamp, dependencies, unsentDrafts } = row;
        return [{
          id,
          title,
          lamp,
          dependencies,
          unsentDrafts,
          required: member(id).required,
        }];
      })
      : [];
    const nextMembers = reconcileKeyed(published.members, [
      ...members,
      ...pendingRow,
    ], (row) => row.id);
    const selectedID = selected?.id ??
      (activeRoot && rooted.has(activeRoot) ? pathSlot : undefined);
    const nextParents = [...parents];
    if (
      crumbs === published.crumbs && nextMembers === published.members &&
      selectedID === published.selected &&
      equalRecordContent(published.task, task) &&
      equalRecordContent(published.follow, location) &&
      equalRecordContent(published.pending, pending) &&
      equalRecordContent(publishedParents, nextParents)
    ) return published;
    publishedParents = nextParents;
    let visibleRows = crumbs;
    return published = {
      task,
      crumbs,
      visibleCrumbs(keys) {
        const visible = new Set(keys);
        return visibleRows = reconcileKeyed(
          visibleRows,
          linkCrumbRow(rows.filter((row) => visible.has(row.key)), parentOf),
          (row) => row.key,
        );
      },
      members: nextMembers,
      selected: selectedID,
      follow: location,
      pending,
    };
  };
  return {
    current,
    follow,
    selectWaiting(id) {
      if (route.state.selectedWaiting !== id) {
        route.update((draft) => {
          draft.selectedWaiting = id;
        });
      }
    },
    selectedWaiting() {
      const location = follow();
      return selectedWaiting(waitingAt(location, taskAt(location)));
    },
    allWaiting() {
      return Object.values(route.state.waiting).filter(
        (entry): entry is PendingTaskMember => !!entry,
      );
    },
    draftTabs(project: ProjectSelection) {
      return Object.values(route.state.waiting).filter(
        (entry): entry is PendingTaskMember =>
          !!entry &&
          entry.target.kind === "new-task" &&
          entry.target.sidecarId === project.sidecarId &&
          entry.target.directory === project.directory,
      );
    },
    accept(location?: TaskLocation) {
      route.update((draft) => {
        draft.location = location;
      });
    },
    waiting(target, value, select) {
      route.update((draft) => {
        const key = pendingCreationKey(target);
        if (value) {
          draft.waiting[key] = value;
          if (select) draft.selectedWaiting = value.id;
        } else {
          if (draft.waiting[key]?.id === draft.selectedWaiting) {
            delete draft.selectedWaiting;
          }
          delete draft.waiting[key];
        }
      });
    },
    creation(project?: ProjectSelection): CreateSessionIntent | undefined {
      const location = follow();
      if (project) return { ...project, kind: "project" };
      if (!location) return;
      const { sidecarId, directory } = location;
      if (location.kind === "task") {
        const task = tasks(location, location.taskID);
        if (!task?.closed) {
          return {
            kind: "task",
            sidecarId,
            directory: task?.directory ?? directory,
            taskID: location.taskID,
          };
        }
        return;
      }
      return { kind: "project", sidecarId, directory };
    },
  };
}
