// SPDX-License-Identifier: LGPL-3.0-only
import type { TaskRecord } from "@otk/protocol";
import type { ProjectSelection } from "./project-navigation.ts";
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
export interface TaskNavigation {
  current(): {
    task?: TaskRecord;
    members: readonly string[];
    selected?: string;
    follow?: TaskLocation;
  };
  follow(): TaskLocation | undefined;
  accept(location?: TaskLocation): void;
  creation(project?: ProjectSelection): CreateSessionIntent | undefined;
}
export function createTaskNavigation(
  tasks: (project: ProjectSelection, id: string) => TaskRecord | undefined,
  factory: StateFactory = createState,
): TaskNavigation {
  const route = factory<{ location?: TaskLocation }>({});
  const follow = () => route.state.location;
  const current = () => {
    const location = follow();
    const task = location?.kind === "task"
      ? tasks(location, location.taskID)
      : undefined;
    return {
      task,
      members: task?.sessions ?? [],
      selected: location?.member,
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
