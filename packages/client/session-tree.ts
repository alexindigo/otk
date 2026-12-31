// SPDX-License-Identifier: LGPL-3.0-only
import {
  type DiscoveredRoot,
  discoveredRootID,
  type IndexMetadata,
  sessionAncestors,
  type SessionListRow,
  type SessionLookup,
  type SessionStructure,
  type SessionTreeTarget,
  type TaskRecord,
} from "@otk/protocol";
import { publishedTaskGroups } from "./tab-groups.ts";
import { treePaths } from "./tree-paths.ts";
import { type CollectionState, collectionState } from "./collection-state.ts";
import type { InboxStatus } from "./inbox.ts";
import { compareDiscovery } from "./entity-state.ts";
export type { SessionListRow } from "@otk/protocol";

/** Readiness of an injected standalone snapshot, not of the live list resource. */
export function snapshotSessionContents(
  entries: readonly IndexMetadata[] | undefined,
  rows: readonly SessionListRow[],
): CollectionState {
  return collectionState(entries !== undefined, rows.length);
}

type SessionTreeBranch = {
  key: string;
  row: SessionListRow;
  depth: number;
  hasChildren: boolean;
  target: SessionTreeTarget;
};
export type SessionTreeItem = SessionTreeBranch & { path: boolean[] };

/** Keep each native subtree intact when ranking the Discovered page by attention. */
export function discoveredSessionRows(
  rows: readonly SessionListRow[],
  rank: (id: string) => { status: InboxStatus; time: number },
): SessionListRow[] {
  type Branch = { rows: SessionListRow[]; status: InboxStatus; time: number };
  const branches: Branch[] = [];
  let branch: Branch | undefined;
  for (const row of rows) {
    if (row.kind !== "session" || row.group !== "discovered") continue;
    if (!branch || row.depth === 0) {
      branch = { rows: [], ...rank(row.id) };
      branches.push(branch);
    }
    branch.rows.push(row);
  }
  return branches.sort(compareDiscovery)
    .flatMap((branch, index) =>
      branch.rows.map((row, at) =>
        at === 0 && row.kind === "session"
          ? { ...row, position: index + 1, size: branches.length }
          : row
      )
    );
}

/** A view over the existing preorder, not a second hierarchy or task owner. */
export function sessionTreeView(
  rows: readonly SessionListRow[],
  scope: { sidecarId: string; directory: string },
  open: (item: SessionTreeBranch) => boolean,
): SessionTreeItem[] {
  const visible: SessionTreeBranch[] = [];
  let hiddenBelow: number | undefined;
  let taskGroup: string | undefined;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const next = rows[index + 1];
    if (row.kind === "heading") {
      taskGroup = row.role === "task" ? row.group : undefined;
    }
    const depth = row.kind === "heading"
      ? row.role === "task" ? 1 : 0
      : row.depth + (taskGroup === row.group ? 2 : 1);
    const hasChildren = next?.kind === "session" &&
      (row.kind === "heading"
        ? next.group === row.group
        : next.parentID === row.id);
    const item: SessionTreeBranch = {
      key: row.key,
      row,
      depth,
      hasChildren,
      target: {
        sidecarId: scope.sidecarId,
        kind: row.kind === "session"
          ? "session"
          : row.group && row.group !== "discovered"
          ? "task"
          : "ungrouped",
        id: row.kind === "session"
          ? row.id
          : row.group === "discovered"
          ? scope.directory
          : row.group || scope.directory,
      },
    };
    const expanded = row.role === "section"
      ? true
      : (row.kind === "heading" || hasChildren)
      ? open(item)
      : true;
    if (hiddenBelow !== undefined && depth > hiddenBelow) continue;
    hiddenBelow = expanded ? undefined : depth;
    visible.push(item);
  }
  // Map collections are separators, not ancestors in the connector topology.
  const paths = treePaths(
    visible,
    (item) => item.row.role ? Math.max(0, item.depth - 1) : item.depth,
  );
  return visible.map((item, index) => ({ ...item, path: paths[index] }));
}

export function sessionFamily(id: string, lookup: SessionLookup): string[] {
  return [id, ...sessionAncestors(id, lookup)];
}
export function familySelection<T extends { sessionID: string }>(
  selection: T,
  lookup: SessionLookup,
): T {
  const node = lookup(selection.sessionID)?.hierarchy;
  if (node) {
    const rootID = node.rootID ?? node.anchorID;
    if (rootID !== selection.sessionID) return { ...selection, rootID };
    const current = { ...selection };
    Reflect.deleteProperty(current, "rootID");
    return current;
  }
  const ancestors = sessionAncestors(selection.sessionID, lookup);
  return ancestors.length
    ? { ...selection, rootID: ancestors.at(-1) }
    : selection;
}

export interface SessionTreeRow<T extends SessionStructure = IndexMetadata> {
  session: T;
  depth: number;
  parentID?: string;
}
export interface SessionTreeGroup<T extends SessionStructure = IndexMetadata> {
  id: string;
  title: string;
  rows: SessionTreeRow<T>[];
}
/** Project view over published membership, including admitted foreign members.
 * Search keeps the ancestry of matching titles for orientation. */
export function sessionTree<T extends SessionStructure>(
  entries: readonly T[],
  tasks: readonly TaskRecord[],
  directory: string,
  query = "",
  directories: readonly string[] = [directory],
  taskOrder?: readonly string[],
  roster?: ReadonlyMap<string, DiscoveredRoot>,
): SessionTreeGroup<T>[] {
  const scopes = new Set(directories);
  const all = new Map(entries.map((entry) => [entry.id, entry]));
  const discovered = (entry: T) => {
    if (entry.hierarchy?.membership?.kind === "pending") return false;
    if (roster?.has(entry.id)) return true;
    const id = discoveredRootID(entry.hierarchy);
    return !!id && (roster ? roster.has(id) : scopes.has(
      entry.hierarchy?.rootDirectory ?? all.get(id)?.directory ?? "",
    ));
  };
  const sessions = entries.filter((entry) => {
    const member = entry.hierarchy?.membership;
    return scopes.has(entry.directory) || discovered(entry) ||
      member?.kind === "assigned" && scopes.has(member.taskDirectory);
  }).sort((a, b) => (a.timeCreated ?? 0) - (b.timeCreated ?? 0));
  const byID = new Map(sessions.map((e) => [e.id, e]));
  const inherited = new Set(sessions.map((entry) => entry.hierarchy?.taskID));
  const ordered = tasks.filter((t) =>
    scopes.has(t.directory) || inherited.has(t.id)
  )
    .sort((a, b) =>
      taskOrder
        ? taskOrder.indexOf(a.id) - taskOrder.indexOf(b.id)
        : a.order - b.order
    );
  const parents = new Map(sessions.map((entry) => {
    const root = discoveredRootID(entry.hierarchy);
    // A page may contain a helper before its intermediate parent. A proven
    // family still belongs under its published root, never as another root.
    const parent = root && root !== entry.id && roster?.has(root) &&
        !byID.has(entry.parentID ?? "")
      ? root
      : entry.parentID;
    return [entry.id, parent];
  }));
  const taskByID = new Map(ordered.map((t) => [t.id, t]));
  const partition = publishedTaskGroups(entries, ordered);
  const pending = "membership-pending";
  const groupFor = (entry: T): string => {
    const owner = partition.owners.get(entry.id);
    const id = owner?.kind === "task" ? owner.id : undefined;
    // Hierarchy and inbox metadata publish independently. Until the named task
    // arrives (or after it is removed), show its sessions as unavailable,
    // not unassigned.
    return id && taskByID.has(id)
      ? id
      : discovered(entry)
      ? "discovered"
      : pending;
  };
  const buckets = new Map<string, T[]>();
  for (const session of sessions) {
    const id = groupFor(session);
    if (!buckets.has(id)) buckets.set(id, []);
    buckets.get(id)!.push(session);
  }
  const needle = query.trim().toLocaleLowerCase();
  return [
    ...ordered.filter((task) =>
      partition.groups.some((group) =>
        group.kind === "task" && group.id === task.id &&
        (group.launchable || group.members.length > 0)
      )
    ).map((t) => ({ id: t.id, title: t.name })),
    ...(buckets.has(pending)
      ? [{ id: pending, title: "Task unavailable" }]
      : []),
    ...(buckets.has("discovered")
      ? [{ id: "discovered", title: "Discovered" }]
      : []),
  ].map((group) => {
    const members = buckets.get(group.id) ?? [];
    const ids = new Set(members.map((e) => e.id));
    const children = new Map<string, T[]>();
    for (const entry of members) {
      const parent = parents.get(entry.id);
      if (!parent || !ids.has(parent)) continue;
      const list = children.get(parent) ?? [];
      list.push(entry);
      children.set(parent, list);
    }
    const visible = new Set<string>();
    for (const entry of members) {
      if (needle && !entry.title.toLocaleLowerCase().includes(needle)) continue;
      let current: T | undefined = entry;
      while (current && ids.has(current.id) && !visible.has(current.id)) {
        visible.add(current.id);
        current = byID.get(parents.get(current.id) ?? "");
      }
    }
    const rows: SessionTreeRow<T>[] = [], visited = new Set<string>();
    const walk = (entry: T) => {
      const stack: SessionTreeRow<T>[] = [{ session: entry, depth: 0 }];
      while (stack.length) {
        const row = stack.pop()!, id = row.session.id;
        if (visited.has(id) || !visible.has(id)) continue;
        visited.add(id);
        rows.push(row);
        const next = children.get(id) ?? [];
        for (let i = next.length - 1; i >= 0; i--) {
          stack.push({ session: next[i], depth: row.depth + 1, parentID: id });
        }
      }
    };
    const roots = new Map(
      members.filter((e) => !ids.has(parents.get(e.id) ?? "")).map(
        (e) => [e.id, e],
      ),
    );
    for (const id of taskByID.get(group.id)?.sessions ?? []) {
      const entry = roots.get(id);
      if (entry) {
        walk(entry);
        roots.delete(id);
      }
    }
    for (const entry of roots.values()) walk(entry);
    for (const entry of members) walk(entry);
    return { ...group, rows };
  }).filter((group) => !needle || group.rows.length > 0);
}

/** Structural cache only: live status, attention and summaries stay in ClientIndex. */
export function createSessionTree(): {
  rows(
    entries: readonly SessionStructure[],
    tasks: readonly TaskRecord[],
    directory: string,
    query?: string,
    directories?: readonly string[],
    taskOrder?: readonly string[],
    roster?: ReadonlyMap<string, DiscoveredRoot>,
  ): SessionListRow[];
} {
  let previousEntries: readonly SessionStructure[] | undefined;
  // Owned task snapshot: callers' task records and arrays may change in place.
  let previousTasks: string | undefined;
  let entryIDs = new Set<string>(), taskRefs = new Set<string | undefined>();
  let previousDirectory = "", previousQuery = "", result: SessionListRow[] = [];
  let previousScopes = "";
  let previousOrder = "";
  let previousRoster: string | undefined;
  return {
    rows(
      entries,
      tasks,
      directory,
      query = "",
      directories = [directory],
      taskOrder,
      roster,
    ) {
      const scopes = JSON.stringify(directories);
      const needle = query.trim().toLocaleLowerCase();
      const order = JSON.stringify(taskOrder);
      const roots = roster && JSON.stringify([...roster.keys()]);
      const sameEntries = entries === previousEntries ||
        (!!previousEntries && entries.length === previousEntries.length &&
          entries.every((entry, i) => {
            const previous = previousEntries![i];
            return entry.id === previous.id &&
              entry.directory === previous.directory &&
              entry.parentID === previous.parentID &&
              entry.title === previous.title &&
              JSON.stringify(entry.hierarchy) ===
                JSON.stringify(previous.hierarchy);
          }));
      if (!sameEntries) {
        entryIDs = new Set(entries.map((entry) => entry.id));
        taskRefs = new Set(entries.map((entry) => entry.hierarchy?.taskID));
      }
      // Only tasks that can own or scope these rows key the cache, so another
      // project's membership changes cost no derivation work here.
      const scoped = new Set(directories);
      const taskKey = JSON.stringify(
        tasks.filter((task) =>
          scoped.has(task.directory) || taskRefs.has(task.id) ||
          task.sessions.some((id) => entryIDs.has(id))
        ).map((task) => [
          task.id,
          task.name,
          task.directory,
          task.order,
          task.sessions,
        ]),
      );
      if (
        sameEntries && taskKey === previousTasks &&
        directory === previousDirectory &&
        needle === previousQuery && scopes === previousScopes &&
        order === previousOrder && roots === previousRoster
      ) return result;
      previousEntries = entries;
      previousTasks = taskKey;
      previousDirectory = directory;
      previousQuery = needle;
      previousScopes = scopes;
      previousOrder = order;
      previousRoster = roots;
      const groups = sessionTree(
        entries,
        tasks,
        directory,
        query,
        directories,
        taskOrder,
        roster,
      );
      const size = groups.reduce((sum, group) => sum + group.rows.length, 0);
      let position = 0;
      result = groups.flatMap(
        (group) => [
          {
            key: `heading:${group.id}`,
            kind: "heading" as const,
            group: group.id,
            title: group.title,
            count: group.id === "discovered"
              ? group.rows.filter(({ session }) =>
                roster
                  ? roster.has(session.id)
                  : discoveredRootID(session.hierarchy) === session.id
              ).length
              : group.rows.length,
          },
          ...group.rows.map((row) => ({
            key: row.session.id,
            kind: "session" as const,
            group: group.id,
            title: group.title,
            id: row.session.id,
            depth: row.depth,
            parentID: row.parentID,
            position: ++position,
            size,
          })),
        ],
      );
      return result;
    },
  };
}
