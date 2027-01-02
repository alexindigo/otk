// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ProjectInactivePolicy,
  type ProjectStatus,
  type ProjectSummary,
  remoteProjectGroup,
  UNKNOWN_REPOSITORY,
} from "./inbox.ts";

export interface ProjectPlacement {
  section: "live" | "archived" | "inactive" | "discovered";
  annotation?: "removed";
}

/** Resolve one checkout's effective inactive intent from its own persisted
 * policy and its canonical parent's policy.
 *
 * - Roots own their own `inactive` flag directly.
 * - Children of an inactive parent inherit `inactive = true` unless they carry
 *   an explicit persisted active override (`!inactive && policy === "active"`),
 *   for both linked worktrees and remote-grouped clones.
 * - Children of an active parent honor their own flag for linked worktrees and
 *   keep D84 remote-grouped clones nested under the active group.
 */
export function effectiveProjectInactive(input: {
  topology?: Pick<
    NonNullable<ProjectSummary["topology"]>,
    "parentDirectory" | "group" | "repoID"
  >;
  inactive: boolean;
  policy?: ProjectInactivePolicy;
  parentInactive?: boolean;
}): boolean {
  const isChild = !!input.topology?.parentDirectory;
  if (!isChild) return input.inactive;
  const groupedChild = !!remoteProjectGroup(input.topology);
  if (input.parentInactive) {
    return !input.inactive && input.policy === "active" ? false : true;
  }
  return groupedChild ? false : input.inactive;
}

/** Lifecycle and attention choose placement and wording at the same boundary. */
export function projectPlacement(input: {
  lifecycle?: Pick<ProjectSummary, "archived" | "availability" | "topology">;
  status: ProjectStatus;
  dependencies?: number;
  liveWork?: true;
  inactive: boolean;
  policy?: ProjectInactivePolicy;
  parentInactive?: boolean;
  added?: boolean;
  hasSessions: boolean;
}): ProjectPlacement {
  const live = input.liveWork || input.status === "working" ||
    input.status === "blocked" ||
    input.status === "dependencies" || (input.dependencies ?? 0) > 0;
  const archived = input.lifecycle?.archived === true;
  // Without a repository there is no live parent: it is never a project row.
  const unknown =
    input.lifecycle?.topology?.canonicalRoot === UNKNOWN_REPOSITORY;
  const inactive = effectiveProjectInactive({
    topology: input.lifecycle?.topology,
    inactive: input.inactive,
    policy: input.policy,
    parentInactive: input.parentInactive,
  });
  // A zero-session template-discovered checkout never moves from Discovered to
  // Inactive solely by inheriting parent inactivity.
  const discoveredOnly = !live && !input.hasSessions && !input.added &&
    input.status === "none" && !input.inactive;
  const section = unknown || archived && !live
    ? "archived"
    : discoveredOnly
    ? "discovered"
    : inactive && !live && input.status === "none"
    ? "inactive"
    : live || input.hasSessions ||
        (input.added && !input.inactive && !inactive) ||
        input.status !== "none"
    ? "live"
    : "discovered";
  return {
    section,
    annotation: input.lifecycle?.availability === "removed"
      ? "removed"
      : undefined,
  };
}

/** The archive belongs to the repository; unproven identities remain local. */
export function archiveEntityID(
  summary: Pick<ProjectSummary, "directory" | "topology">,
): string {
  if (summary.topology?.canonicalRoot === UNKNOWN_REPOSITORY) {
    return UNKNOWN_REPOSITORY;
  }
  return remoteProjectGroup(summary.topology) ??
    summary.topology?.nativeGroup ??
    summary.topology?.repoID ??
    summary.topology?.canonicalRoot ??
    summary.directory;
}

/** Shared lifecycle/attention placement for archive and project membership. */
export function isCheckoutArchived(input: {
  lifecycle?: Pick<ProjectSummary, "archived" | "availability" | "topology">;
  status?: ProjectStatus | null;
  dependencies?: number;
  liveWork?: true;
}): boolean {
  return projectPlacement({
    lifecycle: input.lifecycle,
    status: input.status ?? "none",
    dependencies: input.dependencies,
    liveWork: input.liveWork,
    inactive: false,
    hasSessions: false,
  }).section === "archived";
}

/** A project's own checkout plus non-archived children, or itself as fallback. */
export function contributingProjectLeaves(
  directory: string,
  leaves: Iterable<string>,
  isArchived: (leaf: string) => boolean,
): string[] {
  const result = new Set<string>();
  let hasAny = false;
  for (const leaf of leaves) {
    hasAny = true;
    if (leaf === directory || !isArchived(leaf)) result.add(leaf);
  }
  if (!hasAny) result.add(directory);
  return [...result];
}
