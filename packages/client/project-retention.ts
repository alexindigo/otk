// SPDX-License-Identifier: LGPL-3.0-only
import type { InboxSnapshot } from "@otk/protocol";
import type { ProjectProjectionRow } from "./project-projection.ts";

/** Use the sidebar's placement, not the inactive policy or a raw lamp. */
export function projectReleased(
  row: Pick<ProjectProjectionRow, "section"> | undefined,
): boolean {
  return row?.section === "inactive" || row?.section === "archived";
}

export function removedProjects(
  previous: Iterable<string>,
  current: ReadonlySet<string>,
): string[] {
  return [...previous].filter((directory) => !current.has(directory));
}

/** A complete inbox owns project existence even while session metadata is leased. */
export function retainedProjectDirectories(inbox: InboxSnapshot): Set<string> {
  return new Set([
    ...inbox.projects.map((project) => project.directory),
    ...Object.keys(inbox.summaries ?? {}),
    ...inbox.tasks.map((task) => task.directory),
    ...inbox.discovered ?? [],
  ]);
}
