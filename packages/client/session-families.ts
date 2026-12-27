// SPDX-License-Identifier: LGPL-3.0-only
import {
  entityKey,
  entityRequiresVisibility,
  sessionAncestors,
  type SessionHierarchyNode,
  taskEntityID,
} from "@otk/protocol";
import type { EntityStateStore } from "./entity-state.ts";
import type { OpenedMark } from "./inbox.ts";

export type CrumbLink = "child" | "peer";

export interface SessionFamilyEntry {
  readonly parentID?: string;
  readonly timeCreated?: number;
  readonly hierarchy?: Pick<SessionHierarchyNode, "rootID">;
}

/** Active helper IDs from the task entity that must appear in the session row. */
export function requiredTaskHelpers(
  entities: Pick<EntityStateStore, "get"> | undefined,
  taskID: string,
): string[] {
  const ids = entities?.get(entityKey("task", taskEntityID("task", taskID)))
    ?.helpers?.ids;
  if (!ids?.length) return [];
  const seen = new Set<string>();
  const required: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (entityRequiresVisibility(entities?.get(entityKey("session", id)))) {
      required.push(id);
    }
  }
  return required;
}

/** Resolve which task root owns `id` without fabricating ancestry. */
export function familyAnchor(
  id: string,
  anchors: ReadonlySet<string>,
  entry: (id: string) => SessionFamilyEntry | undefined,
): string | undefined {
  if (anchors.has(id)) return id;
  const rootID = entry(id)?.hierarchy?.rootID;
  if (rootID && anchors.has(rootID)) return rootID;
  return sessionAncestors(id, (key) => ({ parentID: entry(key)?.parentID }))
    .find((ancestor) => anchors.has(ancestor));
}

/** Nearest ancestor of `id` that is present in `visible` (cycle-safe). */
export function nearestVisibleAncestor(
  id: string,
  visible: ReadonlySet<string>,
  parentOf: (id: string) => string | undefined,
): string | undefined {
  return sessionAncestors(id, (key) => ({ parentID: parentOf(key) }))
    .find((ancestor) => visible.has(ancestor));
}

/** Keep already-shown siblings in their previous order and append newcomers. */
export function stabilizeSiblingOrder(
  previous: readonly string[],
  wanted: readonly string[],
): string[] {
  if (!previous.length || wanted.length <= 1) return [...wanted];
  const rank = new Map<string, number>();
  for (let i = 0; i < previous.length; i++) rank.set(previous[i], i);
  const kept: string[] = [];
  const added: string[] = [];
  for (const id of wanted) {
    if (rank.has(id)) kept.push(id);
    else added.push(id);
  }
  kept.sort((a, b) => rank.get(a)! - rank.get(b)!);
  return [...kept, ...added];
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareSiblings(
  a: string,
  b: string,
  opened: ReadonlyMap<string, OpenedMark>,
  createdAt: (id: string) => number | undefined,
): number {
  const markA = opened.get(a);
  const markB = opened.get(b);
  if (markA && markB) {
    return (markA.pendingOrder ?? 0) - (markB.pendingOrder ?? 0) ||
      (markA.openedAt ?? -1) - (markB.openedAt ?? -1) ||
      compareIds(a, b);
  }
  if (markA) return -1;
  if (markB) return 1;
  const timeA = createdAt(a);
  const timeB = createdAt(b);
  if (timeA !== undefined && timeB !== undefined && timeA !== timeB) {
    return timeA - timeB;
  }
  if (timeA !== undefined && timeB === undefined) return -1;
  if (timeA === undefined && timeB !== undefined) return 1;
  return compareIds(a, b);
}

/** Order one family root-first and depth-first under nearest visible ancestors. */
export function orderSessionFamily(input: {
  anchor?: string;
  ids: readonly string[];
  opened: ReadonlyMap<string, OpenedMark>;
  parentOf: (id: string) => string | undefined;
  createdAt: (id: string) => number | undefined;
  previous?: readonly string[];
}): string[] {
  const unique: string[] = [];
  const inRow = new Set<string>();
  for (const id of input.ids) {
    if (inRow.has(id)) continue;
    inRow.add(id);
    unique.push(id);
  }
  if (unique.length <= 1) return unique;

  const previous = input.previous ?? [];
  const children = new Map<string, string[]>();
  const top: string[] = [];
  for (const id of unique) {
    const parent = nearestVisibleAncestor(id, inRow, input.parentOf);
    if (parent !== undefined) {
      const list = children.get(parent);
      if (list) list.push(id);
      else children.set(parent, [id]);
    } else {
      top.push(id);
    }
  }

  const orderSiblings = (siblings: readonly string[], anchorFirst: boolean) => {
    const sorted = [...siblings].sort((a, b) =>
      (anchorFirst
        ? Number(b === input.anchor) - Number(a === input.anchor)
        : 0) || compareSiblings(a, b, input.opened, input.createdAt)
    );
    if (!anchorFirst || !input.anchor || !sorted.includes(input.anchor)) {
      return stabilizeSiblingOrder(previous, sorted);
    }
    const rest = sorted.filter((id) => id !== input.anchor);
    return [input.anchor, ...stabilizeSiblingOrder(previous, rest)];
  };

  const ordered: string[] = [];
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    ordered.push(id);
    const list = children.get(id);
    if (!list?.length) return;
    for (const child of orderSiblings(list, false)) visit(child);
  };

  for (const root of orderSiblings(top, true)) visit(root);
  // Cycle-safe fallback: if a parentID cycle keeps nodes out of `top`, visit
  // remaining nodes deterministically without dropping any session.
  if (visited.size < unique.length) {
    const remaining = orderSiblings(
      unique.filter((id) => !visited.has(id)),
      true,
    );
    for (const id of remaining) visit(id);
  }
  return ordered;
}

export interface TaskFamilyMember {
  readonly id: string;
  readonly family: string;
  readonly requiredRoot: boolean;
}

/** Partition and order a task's visible sessions by `task.sessions` family. */
export function orderTaskFamilies(input: {
  roots: readonly string[];
  activePath: readonly string[];
  opened: ReadonlyMap<string, OpenedMark>;
  requiredRoots?: readonly string[];
  requiredHelpers: readonly string[];
  entry: (id: string) => SessionFamilyEntry | undefined;
  activeRoot?: string;
  previous?: readonly string[];
}): TaskFamilyMember[] {
  const anchors = new Set(input.roots);
  const byFamily = new Map<string, string[]>(
    input.roots.map((root) => [root, []]),
  );
  const requiredRoots = new Set<string>();
  const unattached: string[] = [];
  const addTo = (family: string, id: string) => {
    const list = byFamily.get(family);
    if (list) list.push(id);
    else byFamily.set(family, [id]);
  };

  for (const id of input.activePath) {
    const owner = familyAnchor(id, anchors, input.entry) ??
      (input.activeRoot && anchors.has(input.activeRoot)
        ? input.activeRoot
        : undefined);
    if (owner) addTo(owner, id);
    else unattached.push(id);
  }
  for (const id of input.opened.keys()) {
    const owner = familyAnchor(id, anchors, input.entry);
    if (owner) addTo(owner, id);
  }
  for (const id of input.requiredRoots ?? []) {
    if (anchors.has(id)) {
      requiredRoots.add(id);
      addTo(id, id);
    }
  }
  for (const id of input.requiredHelpers) {
    const owner = familyAnchor(id, anchors, input.entry);
    if (owner) {
      requiredRoots.add(owner);
      addTo(owner, owner);
      addTo(owner, id);
    } else {
      unattached.push(id);
    }
  }

  const parentOf = (id: string) => input.entry(id)?.parentID;
  const createdAt = (id: string) => input.entry(id)?.timeCreated;
  const seen = new Set<string>();
  const result: TaskFamilyMember[] = [];
  for (const anchor of input.roots) {
    const ids = byFamily.get(anchor);
    if (!ids?.length) continue;
    const ordered = orderSessionFamily({
      anchor,
      ids,
      opened: input.opened,
      parentOf,
      createdAt,
      previous: input.previous,
    });
    for (const id of ordered) {
      if (seen.has(id)) continue;
      seen.add(id);
      result.push({
        id,
        family: anchor,
        requiredRoot: id === anchor && requiredRoots.has(anchor),
      });
    }
  }
  const uniqueUnattached = [...new Set(unattached)].sort((a, b) =>
    compareSiblings(a, b, input.opened, createdAt)
  );
  for (
    const id of stabilizeSiblingOrder(input.previous ?? [], uniqueUnattached)
  ) {
    if (seen.has(id)) continue;
    seen.add(id);
    result.push({ id, family: id, requiredRoot: false });
  }
  return result;
}

/** Recompute `link` and `visibleDepth` from the currently visible rows. */
export function linkSessionFamilyRows<
  T extends
    | {
      readonly key: string;
      readonly sessionID: string;
      readonly family: string;
    }
    | {
      readonly key: string;
      readonly waiting: unknown;
      readonly family?: undefined;
    },
>(
  items: readonly T[],
  parentOf: (id: string) => string | undefined,
): Array<T & { readonly link?: CrumbLink; readonly visibleDepth: number }> {
  const visible = new Set<string>();
  for (const item of items) {
    if ("sessionID" in item) visible.add(item.sessionID);
  }
  const seenFamily = new Set<string>();
  return items.map((item, at) => {
    if (!("sessionID" in item)) {
      return { ...item, link: undefined, visibleDepth: 0 };
    }
    const ancestors = sessionAncestors(
      item.sessionID,
      (id) => ({ parentID: parentOf(id) }),
    ).filter((id) => visible.has(id));
    const nearest = ancestors[0];
    const previous = items[at - 1];
    const hadFamilyMember = seenFamily.has(item.family);
    seenFamily.add(item.family);
    let link: CrumbLink | undefined;
    if (hadFamilyMember) {
      link = previous && "sessionID" in previous &&
          previous.family === item.family &&
          nearest === previous.sessionID
        ? "child"
        : "peer";
    }
    return {
      ...item,
      link,
      visibleDepth: ancestors.length,
    };
  });
}
