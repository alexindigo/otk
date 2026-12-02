// SPDX-License-Identifier: LGPL-3.0-only
import {
  entityKey,
  type EntityLamp,
  entityRequiresVisibility,
  type SessionHierarchyNode,
  type TaskRecord,
} from "@otk/protocol";
import type { EntityStateStore } from "./entity-state.ts";
import type { ProjectSelection } from "./project-navigation.ts";
import { sessionTitle } from "./session-title.ts";
import { createState, type StateFactory } from "./state.ts";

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
  waiting?: PendingTaskMember["phase"];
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
  readonly pendingID: PendingTaskMember["id"];
}
export interface TaskNavigationView {
  task?: TaskRecord;
  members: readonly TaskMember[];
  /** Root of the viewed member, not the foreground helper's route ID. */
  selected?: string;
  follow?: TaskLocation;
  pending?: PendingTaskMember;
}
export interface TaskNavigation {
  current(): TaskNavigationView;
  follow(): TaskLocation | undefined;
  accept(location?: TaskLocation): void;
  waiting(value?: PendingTaskMember): void;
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
  },
): TaskNavigation {
  const route = factory<
    { location?: TaskLocation; waiting?: PendingTaskMember }
  >({});
  const follow = () => route.state.location;
  const current = (): TaskNavigationView => {
    const location = follow();
    const waiting = route.state.waiting;
    const pending =
      waiting && waiting.target.sidecarId === location?.sidecarId &&
        waiting.target.kind === location.kind &&
        (waiting.target.kind === "task" && location.kind === "task"
          ? waiting.target.taskID === location.taskID
          : waiting.target.directory === location.directory)
        ? waiting
        : undefined;
    const pendingRow: TaskMember[] = pending
      ? [{
        id: pending.id,
        title: "New session",
        lamp: { state: "none" },
        required: true,
        waiting: pending.phase,
      }]
      : [];
    if (location?.kind !== "task") {
      return {
        members: pendingRow,
        selected: pending?.id,
        follow: location,
        pending,
      };
    }
    const task = tasks(location, location.taskID);
    if (!task) return { members: [], follow: location };
    const entry = (id: string) => sources?.entry(location, id);
    const entities = sources?.entities(location);
    const stale = entities?.isStale;
    const routeID = location.member;
    const root = routeID &&
      (task.sessions.includes(routeID)
        ? routeID
        : entry(routeID)?.hierarchy?.rootID);
    return {
      task,
      members: [
        ...task.sessions.map((id) => {
          // Retain last-known attention for fitting across a disconnected gap;
          // do not paint a live lamp while the replica is stale.
          const entity = entities?.get(entityKey("session", id));
          return {
            id,
            title: sessionTitle(id, entry(id)?.title),
            lamp: { state: stale ? "none" as const : entity?.state ?? "none" },
            dependencies: stale ? undefined : entity?.dependencies,
            required: entityRequiresVisibility(entity),
          };
        }),
        ...pendingRow,
      ],
      selected: pending?.id ??
        (root && task.sessions.includes(root) ? root : undefined),
      follow: location,
      pending,
    };
  };
  return {
    current,
    follow,
    accept(location?: TaskLocation) {
      route.update((draft) => {
        draft.location = location;
      });
    },
    waiting(value) {
      route.update((draft) => {
        draft.waiting = value;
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
