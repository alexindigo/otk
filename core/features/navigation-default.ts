// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessCore } from "@otk/harness";
import {
  type IndexMetadata,
  type ProjectDefault,
  type ProjectStatus,
  type RememberedOutcome,
  type SessionHierarchyNode,
  type SessionMetadata,
  type SessionStructure,
  type TaskDestination,
  type TaskRecord,
  urgentStatus,
} from "@otk/protocol";
import type { SessionHierarchy } from "../index/session-hierarchy.ts";

type OwnerState = "ready" | "pending" | "unavailable";
type OpenMark = "open" | "closed" | "notOpened";

/** Build the navigation.default result, attaching TaskDestination and lightweight
 * project task/session context when available so project switches render active
 * tasks and selected-task sessions in one RPC hop without waiting on bulk inbox. */
export function projectDefaultResult(
  destination: string | null,
  remembered: RememberedOutcome | undefined,
  resolveDestination?: (id: string) => TaskDestination | null | undefined,
  projectContext?: {
    tasks?: readonly TaskRecord[];
    openedSessions?: Readonly<Record<string, number | null>>;
    taskSessions?: readonly SessionStructure[];
  },
): ProjectDefault {
  const taskDestination = destination && resolveDestination
    ? resolveDestination(destination) ?? undefined
    : undefined;
  const projectTasks = projectContext?.tasks?.length
    ? projectContext.tasks.map((task) => ({
      ...task,
      sessions: [...task.sessions],
    }))
    : undefined;
  const openedSessions = projectContext?.openedSessions &&
      Object.keys(projectContext.openedSessions).length
    ? { ...projectContext.openedSessions }
    : undefined;
  const taskSessions = projectContext?.taskSessions?.length
    ? [...projectContext.taskSessions]
    : undefined;
  return {
    destination,
    ...(remembered ? { remembered } : {}),
    ...(taskDestination ? { taskDestination } : {}),
    ...(projectTasks ? { projectTasks } : {}),
    ...(openedSessions ? { openedSessions } : {}),
    ...(taskSessions ? { taskSessions } : {}),
  };
}

export function rememberedOutcome(state: {
  deleted: boolean;
  owner: OwnerState;
  inProject?: boolean;
  mark: OpenMark;
}): RememberedOutcome {
  if (state.deleted) return "deleted";
  if (state.owner === "unavailable") return "ownerUnavailable";
  if (state.owner === "pending" || state.inProject === undefined) {
    return "unproven";
  }
  if (!state.inProject) return "outOfProject";
  return state.mark === "open" ? "selected" : state.mark;
}

/** Project defaults are independent of the browser's acquired index window. */
export class NavigationDefault {
  constructor(
    readonly source: {
      hierarchy: SessionHierarchy;
      scopes(directory: string, repository?: boolean): readonly string[];
      entries(directory: string): readonly IndexMetadata[];
      status(id: string): ProjectStatus;
      open?(id: string): boolean;
      openTaskEntries?(): Iterable<IndexMetadata>;
      openMark?(id: string): OpenMark;
      owner?(id: string): OwnerState;
      deleted?(id: string): boolean;
      taskDestination?(id: string): TaskDestination | null | undefined;
      projectTasks?(directory: string): readonly TaskRecord[];
      openedSessions?(
        directory: string,
        taskID?: string,
      ): Record<string, number | null>;
      taskSessions?(
        taskID: string,
        opened?: Readonly<Record<string, number | null>>,
      ): SessionStructure[];
    },
  ) {}
  async resolve(
    sessions: Pick<HarnessCore, "identities" | "listSessions">,
    input: {
      directory: string;
      preferred?: string;
      attention?: boolean;
      includeDestination?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<ProjectDefault> {
    const { hierarchy } = this.source;
    const directory = hierarchy.project(input.directory);
    const checkout = hierarchy.repository(directory) !== directory;
    const reveal = input.attention === true;
    const scopes = [...new Set(this.source.scopes(directory, input.attention))];
    const entries = () => scopes.flatMap((scope) => this.source.entries(scope));
    const inCheckout = (row: { id: string }) =>
      scopes.includes(hierarchy.node(row.id)?.projectDirectory ?? "");
    function belongsToProject(node: SessionHierarchyNode): boolean {
      // A task owns navigation membership, not the session's native checkout.
      return node.taskDirectory === undefined
        ? scopes.includes(node.projectDirectory)
        : hierarchy.project(node.taskDirectory) === directory;
    }
    const current = <T extends { id: string }>(row: T) =>
      entries().find((entry) => entry.id === row.id) ?? row;
    const available = (id: string) =>
      reveal || this.source.open?.(id) !== false;
    const eligible = (row: { id: string; deleted?: unknown }) =>
      inCheckout(row) && available(row.id) && !current(row).deleted;
    const recent = (
      a: Pick<SessionMetadata, "id" | "timeUpdated">,
      b: Pick<SessionMetadata, "id" | "timeUpdated">,
    ) => b.timeUpdated - a.timeUpdated || b.id.localeCompare(a.id);
    const attention = () =>
      entries().filter((row) =>
        !row.deleted && inCheckout(row) && available(row.id) &&
        this.source.status(row.id) !== "none"
      ).sort((a, b) => {
        const x = this.source.status(a.id), y = this.source.status(b.id);
        return x === y ? recent(a, b) : urgentStatus(x, y) === x ? -1 : 1;
      })[0]?.id;
    // Human-root resolution is only a project default. An explicit checkout or
    // attention target must retain its session identity and checkout.
    const proven = (id: string) => {
      signal?.throwIfAborted();
      const node = hierarchy.node(id);
      if (
        !node || !scopes.includes(node.projectDirectory) || !available(id) ||
        entries().find((entry) => entry.id === id)?.deleted
      ) return null;
      if (reveal || checkout) return id;
      const root = node?.ancestry === "complete" ? node.rootID : undefined;
      if (!root) return null;
      return available(root) &&
          !entries().find((entry) => entry.id === root)?.deleted
        ? root
        : id;
    };
    const human = async (id: string) => {
      const root = proven(id);
      if (root) return root;
      await hierarchy.prepare(
        await sessions.identities([id], signal),
        (ids, signal) => sessions.identities(ids, signal),
        signal,
      );
      signal?.throwIfAborted();
      return proven(id);
    };
    signal?.throwIfAborted();
    let remembered: RememberedOutcome | undefined;
    const result = (destination: string | null): ProjectDefault => {
      if (!input.includeDestination) {
        return projectDefaultResult(destination, remembered);
      }
      const taskDest = destination
        ? this.source.taskDestination?.(destination) ?? undefined
        : undefined;
      const taskID = taskDest?.task?.id ??
        (taskDest?.hierarchy.membership?.kind === "assigned"
          ? taskDest.hierarchy.membership.taskID
          : undefined);
      const tasks = this.source.projectTasks?.(directory);
      const openedSessions = this.source.openedSessions?.(directory, taskID);
      const taskSessions = taskID
        ? this.source.taskSessions?.(taskID, openedSessions)
        : undefined;
      return projectDefaultResult(
        destination,
        remembered,
        taskDest ? () => taskDest : undefined,
        { tasks, openedSessions, taskSessions },
      );
    };
    // Remember the exact selection only while it is still open.
    if (input.preferred && !input.attention) {
      const id = input.preferred;
      const owner = () => this.source.owner?.(id) ?? "ready";
      const deleted = () =>
        this.source.deleted?.(id) ??
          !!entries().find((entry) => entry.id === id)?.deleted;
      let inProject: boolean | undefined;
      if (!deleted() && owner() === "ready") {
        const rows = await sessions.identities([id], signal);
        await hierarchy.prepare(
          rows,
          sessions.identities,
          signal,
        );
        const node = rows.some((row) => row.id === id) && hierarchy.node(id);
        if (node) inProject = belongsToProject(node);
      }
      signal?.throwIfAborted();
      remembered = rememberedOutcome({
        deleted: deleted(),
        owner: owner(),
        inProject,
        mark: this.source.openMark?.(id) ??
          (available(id) ? "open" : "notOpened"),
      });
      if (remembered === "selected") return result(id);
      if (remembered === "ownerUnavailable" || remembered === "unproven") {
        return result(null);
      }
    }
    const urgent = attention();
    if (urgent) {
      const root = await human(urgent);
      if (root && proven(urgent) === root) return result(root);
    }
    if (this.source.open) {
      // The catalog includes the retained identities of persisted opens. A
      // paged native recency query can miss the open session behind closed rows.
      // The lamp is a D7 reveal, not a project-default fallback.
      if (reveal) return result(null);
      const candidates = [
        ...entries(),
        ...this.source.openTaskEntries?.() ?? [],
      ];
      return result(
        candidates.filter(({ id, deleted }) => {
          if (deleted || !available(id) || this.source.deleted?.(id)) {
            return false;
          }
          const node = hierarchy.node(id);
          return node?.ancestry === "complete" &&
            (scopes.includes(node.projectDirectory) || belongsToProject(node));
        }).sort(recent)[0]?.id ?? null,
      );
    }
    const candidates: SessionMetadata[] = [];
    for (const scope of scopes) {
      const page = await sessions.listSessions({
        directory: scope,
        ...(checkout ? {} : { parentID: null }),
        limit: 1,
      }, signal);
      await hierarchy.prepare(
        page.items,
        (ids, signal) => sessions.identities(ids, signal),
        signal,
      );
      candidates.push(
        ...page.items.filter((row) =>
          (checkout || !current(row).parentID) && eligible(row)
        ),
      );
    }
    signal?.throwIfAborted();
    const late = attention();
    if (late) {
      const root = await human(late);
      if (root && proven(late) === root) return result(root);
    }
    return result(
      candidates.map(current).filter((row) =>
        (checkout || !row.parentID) && eligible(row) &&
        proven(row.id) === row.id
      )
        .sort(recent)[0]?.id ??
        null,
    );
  }
}
