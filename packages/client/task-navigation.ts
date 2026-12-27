// SPDX-License-Identifier: LGPL-3.0-only
import {
  entityKey,
  type EntityLamp,
  entityRequiresVisibility,
  sessionAncestors,
  type SessionHierarchyNode,
  type TaskRecord,
} from "@otk/protocol";
import {
  type EntityStateStore,
  entityWorking,
  sessionEvidence,
} from "./entity-state.ts";
import type { OpenedMark } from "./inbox.ts";
import type { ProjectSelection } from "./project-navigation.ts";
import { equalRecordContent, reconcileKeyed } from "./reconcile-keyed.ts";
import {
  type CrumbLink,
  familyAnchor,
  linkSessionFamilyRows,
  orderTaskFamilies,
  requiredTaskHelpers,
} from "./session-families.ts";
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
  readonly current: boolean;
  readonly required: boolean;
  readonly link?: CrumbLink;
  readonly visibleDepth: number;
}

export interface SessionCrumb extends CrumbFace {
  readonly key: string;
  readonly sessionID: string;
  readonly family: string;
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
  readonly family?: undefined;
  readonly waiting: NonNullable<TaskMember["waiting"]>;
}

export type CrumbRowItem = SessionCrumb | WaitingCrumb;
type UnlinkedCrumb =
  | Omit<SessionCrumb, "link" | "visibleDepth">
  | Omit<WaitingCrumb, "link" | "visibleDepth">;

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

export function createTaskNavigation(
  tasks: (project: ProjectSelection, id: string) => TaskRecord | undefined,
  factory: StateFactory = createState,
  sources?: {
    entry(project: ProjectSelection, id: string):
      | {
        title: string;
        parentID?: string;
        directory?: string;
        timeCreated?: number;
        hierarchy?: Pick<SessionHierarchyNode, "rootID">;
      }
      | undefined;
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
  let previousTaskKey: string | undefined;
  let previousOrder: string[] = [];
  const current = (activePath?: TrailModel["path"]): TaskNavigationView => {
    const hasPath = activePath !== undefined;
    const pathInput = activePath ?? [];
    const location = follow();
    const task = taskAt(location);
    const pending = waitingAt(location, task);
    const selected = selectedWaiting(pending);
    const pendingRow: TaskMember[] = pending
      ? [{
        id: pending.id,
        title: "New session",
        lamp: { state: "none" },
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
      previousTaskKey = undefined;
      previousOrder = [];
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
    const entities = sources?.entities(location);
    const stale = entities?.isStale;
    const routeID = location.member;
    const opened = sources?.opened?.(location) ?? new Map(
      [...entities?.values() ?? []].flatMap((value) =>
        value.kind === "session" && value.opened
          ? [[value.id, { openedAt: value.openedAt } satisfies OpenedMark]]
          : []
      ),
    );
    const requiredHelpers = task ? requiredTaskHelpers(entities, task.id) : [];
    const requiredHelperSet = new Set(requiredHelpers);
    const path = task
      ? pathInput.filter(({ id }) =>
        id === routeID || opened.has(id) || requiredHelperSet.has(id)
      )
      : pathInput;
    const pathSlot = path[0]?.id;
    const pathByID = new Map(path.map((item) => [item.id, item]));
    const anchors = new Set(task?.sessions ?? []);
    const activeRoot = routeID && task
      ? familyAnchor(routeID, anchors, entry)
      : undefined;
    const requiredTaskRoots = task
      ? requiredTaskRootIDs(
        task.sessions,
        entities,
        new Set([...pathByID.keys(), ...opened.keys()]),
      )
      : [];
    const requiredTaskRootSet = new Set(requiredTaskRoots);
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
          entry(id)?.title ?? sources?.title?.(location, id),
        ),
        lamp: working ? { state, working: true } : { state },
        dependencies: stale ? undefined : entity?.dependencies,
        required: entityRequiresVisibility(entity),
      };
    };
    const parents = new Map<string, string | undefined>();
    const recordAncestry = (id: string) => {
      let cursor: string | undefined = id;
      while (cursor && !parents.has(cursor)) {
        const parent: string | undefined = entry(cursor)?.parentID;
        parents.set(cursor, parent);
        cursor = parent;
      }
    };
    const session = (
      id: string,
      family: string,
      pathItem?: TrailCrumb,
      requiredRoot = false,
    ): UnlinkedCrumb => {
      const metadata = entry(id);
      const key = entityKey("session", id);
      const { title, lamp, dependencies, required } = member(id);
      recordAncestry(id);
      return {
        key: id,
        sessionID: id,
        family,
        title,
        lamp,
        dependencies,
        required: !!pathItem || requiredRoot || required,
        current: id === routeID && !selected,
        depth: pathItem?.depth ??
          sessionAncestors(id, (key) => ({ parentID: entry(key)?.parentID }))
            .length,
        helper: pathItem?.helper ?? !!metadata?.parentID,
        kind: pathItem?.kind ?? (metadata?.parentID ? "helper" : "member"),
        activePath: !!pathItem,
        actions: {
          sidecarId: location.sidecarId,
          directory: metadata?.directory ?? location.directory,
          retry: entities && sessionEvidence(entities, key)?.retry,
        },
      };
    };
    const sessions: UnlinkedCrumb[] = task
      ? (() => {
        const taskKey = `${location.sidecarId}\0${task.directory}\0${task.id}`;
        const previous = taskKey === previousTaskKey ? previousOrder : [];
        const ordered = orderTaskFamilies({
          roots: task.sessions,
          activePath: path.map(({ id }) => id),
          opened,
          requiredRoots: requiredTaskRoots,
          requiredHelpers,
          entry,
          activeRoot,
          previous,
        });
        if (hasPath) {
          previousTaskKey = taskKey;
          previousOrder = ordered.map(({ id }) => id);
        }
        return ordered.map(({ id, family, requiredRoot }) =>
          session(id, family, pathByID.get(id), requiredRoot)
        );
      })()
      : (() => {
        if (hasPath) {
          previousTaskKey = undefined;
          previousOrder = [];
        }
        const familyRoot = path[0]?.id;
        return path.map((item) =>
          session(item.id, familyRoot ?? item.id, item)
        );
      })();
    const rows: UnlinkedCrumb[] = [
      ...sessions,
      ...pendingRow.map(({ id, waiting, title, lamp }): UnlinkedCrumb => ({
        key: id,
        title,
        lamp,
        required: true,
        current: id === selected?.id,
        waiting: waiting!,
      })),
    ];
    const parentOf = (id: string) => parents.get(id);
    const crumbs = reconcileKeyed(
      published.crumbs,
      linkSessionFamilyRows(rows, parentOf),
      (row) => row.key,
    );
    // Compatibility for the old renderer until it switches to the flat list.
    const members = task
      ? sessions.flatMap((row): TaskMember[] => {
        if (
          !("sessionID" in row) ||
          (!opened.has(row.sessionID) && row.sessionID !== pathSlot &&
            !requiredTaskRootSet.has(row.sessionID)) ||
          (row.activePath && row.sessionID !== pathSlot)
        ) {
          return [];
        }
        const { sessionID: id, title, lamp, dependencies } = row;
        return [{
          id,
          title,
          lamp,
          dependencies,
          required: member(id).required,
        }];
      })
      : [];
    const nextMembers = reconcileKeyed(published.members, [
      ...members,
      ...pendingRow,
    ], (row) => row.id);
    const selectedID = selected?.id ??
      (activeRoot && anchors.has(activeRoot) ? pathSlot : undefined);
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
          linkSessionFamilyRows(
            rows.filter((row) => visible.has(row.key)),
            parentOf,
          ),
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
