// SPDX-License-Identifier: LGPL-3.0-only
import {
  entityKey,
  type EntityLamp,
  entityRequiresVisibility,
  type SessionHierarchyNode,
  type TaskRecord,
} from "@otk/protocol";
import type { EntityStateStore } from "./entity-state.ts";
import type { OpenedMark } from "./inbox.ts";
import type { ProjectSelection } from "./project-navigation.ts";
import { sessionTitle } from "./session-title.ts";
import { createState, type StateFactory } from "./state.ts";
import type { TrailModel } from "./task-breadcrumbs.ts";

export type TaskLocation =
  & ProjectSelection
  & (
    | { kind: "task"; taskID: string; member?: string }
    | { kind: "discovered"; member?: string }
    | { kind: "project"; member?: string }
  );
export type CreateSessionIntent =
  & ProjectSelection
  & (
    | { kind: "task"; taskID: string }
    | { kind: "project" }
  );
export function pendingCreationKey(target: CreateSessionIntent): string {
  return JSON.stringify([
    target.sidecarId,
    target.directory,
    target.kind === "task" ? ["task", target.taskID] : "project",
  ]);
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
  phase: "pending" | "failed" | "ready";
  reason?: string;
}
/** A local creation intent, never a session selection or URL. */
export interface PendingCreationTarget {
  readonly sidecarId: string;
  readonly creationKey: string;
  readonly pendingID: PendingTaskMember["id"];
}
export interface TaskNavigationView {
  task?: TaskRecord;
  members: readonly TaskMember[];
  /** The position at which to render the active ancestry or creation. */
  selected?: string;
  follow?: TaskLocation;
  pending?: PendingTaskMember;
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
  creation(project?: ProjectSelection): CreateSessionIntent | undefined;
}
export function createTaskNavigation(
  tasks: (project: ProjectSelection, id: string) => TaskRecord | undefined,
  factory: StateFactory = createState,
  sources?: {
    entry(project: ProjectSelection, id: string):
      | { title: string; hierarchy?: Pick<SessionHierarchyNode, "rootID"> }
      | undefined;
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
  const waitingAt = (location?: TaskLocation, task?: TaskRecord) =>
    location && location.kind !== "discovered"
      ? route.state.waiting[
        pendingCreationKey({
          ...location,
          directory: task?.directory ?? location.directory,
        })
      ]
      : undefined;
  const selectedWaiting = (pending?: PendingTaskMember) =>
    pending && pending.id === route.state.selectedWaiting ? pending : undefined;
  const current = (activePath: TrailModel["path"] = []): TaskNavigationView => {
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
    if (location?.kind !== "task") {
      return {
        members: pendingRow,
        selected: selected?.id,
        follow: location,
        pending,
      };
    }
    if (!task) return { members: [], follow: location };
    const entry = (id: string) => sources?.entry(location, id);
    const entities = sources?.entities(location);
    const stale = entities?.isStale;
    const routeID = location.member;
    const activeRoot = routeID &&
      (task.sessions.includes(routeID)
        ? routeID
        : entry(routeID)?.hierarchy?.rootID);
    const rooted = new Map<string, (OpenedMark & { id: string })[]>(
      task.sessions.map((id) => [id, []]),
    );
    const opened = sources?.opened?.(location) ?? new Map(
      [...entities?.values() ?? []].flatMap((value) =>
        value.kind === "session" && value.opened
          ? [[value.id, { openedAt: value.openedAt } satisfies OpenedMark]]
          : []
      ),
    );
    const pathSlot = activePath[0]?.id;
    // Reserve one slot in the active family for the visible D67 path.
    const onPath = new Set(activePath.map(({ id }) => id));
    for (const [id, mark] of opened) {
      if (onPath.has(id)) continue;
      const owner = rooted.has(id) ? id : entry(id)?.hierarchy?.rootID;
      if (owner) rooted.get(owner)?.push({ id, ...mark });
    }
    const member = (id: string): TaskMember => {
      // Retain last-known attention for fitting across a disconnected gap;
      // do not paint a live lamp while the replica is stale.
      const entity = entities?.get(entityKey("session", id));
      return {
        id,
        title: sessionTitle(id, entry(id)?.title),
        lamp: { state: stale ? "none" : entity?.state ?? "none" },
        dependencies: stale ? undefined : entity?.dependencies,
        required: entityRequiresVisibility(entity),
      };
    };
    const members = task.sessions.flatMap((anchor) => {
      const slot = anchor === activeRoot ? pathSlot : undefined;
      const rest = rooted.get(anchor)!.sort((a, b) =>
        Number(b.id === anchor) - Number(a.id === anchor) ||
        (a.pendingOrder ?? 0) - (b.pendingOrder ?? 0) ||
        (a.openedAt ?? -1) - (b.openedAt ?? -1) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      );
      return [
        ...(slot ? [member(slot)] : []),
        ...rest.map(({ id }) => member(id)),
      ];
    });
    return {
      task,
      members: [...members, ...pendingRow],
      selected: selected?.id ??
        (activeRoot && rooted.has(activeRoot) ? pathSlot : undefined),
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
