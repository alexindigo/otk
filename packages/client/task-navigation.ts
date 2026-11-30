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
}
export interface TaskNavigationView {
  task?: TaskRecord;
  members: readonly TaskMember[];
  /** Root of the viewed member, not the foreground helper's route ID. */
  selected?: string;
  follow?: TaskLocation;
}
export interface TaskNavigation {
  current(): TaskNavigationView;
  follow(): TaskLocation | undefined;
  accept(location?: TaskLocation): void;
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
  const route = factory<{ location?: TaskLocation }>({});
  const follow = () => route.state.location;
  const current = (): TaskNavigationView => {
    const location = follow();
    if (location?.kind !== "task") return { members: [], follow: location };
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
      members: task.sessions.map((id) => {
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
      }),
      selected: root && task.sessions.includes(root) ? root : undefined,
      follow: location,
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
