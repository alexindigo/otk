// SPDX-License-Identifier: LGPL-3.0-only
import type { TaskRecord } from "./inbox.ts";

/** Native family identity and checkout-local presentation are different facts. */
export interface SessionHierarchyNode {
  familyID: string;
  /** Proven parentless human root; absent for unresolved or cyclic ancestry. */
  rootID?: string;
  /** Native location of the proven root, not the helper's checkout. */
  rootDirectory?: string;
  ancestry: "complete" | "unresolved" | "cyclic";
  anchorID: string;
  projectDirectory: string;
  taskID?: string;
  /** One authoritative verdict shared by the whole proven subtree. */
  membership?: TaskMembership;
  taskDirectory?: string;
  /** Name of the owning task, even when the task's checkout is not leased. */
  taskTitle?: string;
  mandatory: boolean;
  followParent: boolean;
}
export type TaskMembership = { kind: "pending" } | {
  kind: "unassigned";
  rootID: string;
  /** Emitted for early protocol 29 consumers; not a current policy input. */
  visibility?: "legacy";
} | { kind: "assigned"; taskID: string; taskDirectory: string; rootID: string };

/** An ordered task anchor is a destination only after the owner proves it. */
export function isAssignedTaskRoot(
  node: SessionHierarchyNode | undefined,
  sessionID: string,
  taskID: string,
): boolean {
  const member = node?.membership;
  return node?.ancestry === "complete" && node.rootID === sessionID &&
    member?.kind === "assigned" && member.taskID === taskID &&
    member.rootID === sessionID;
}

/** The discovered family of a session, including helpers across checkouts. */
export function discoveredRootID(
  node?: SessionHierarchyNode,
): string | undefined {
  const member = node?.membership;
  return node?.ancestry === "complete" && member?.kind === "unassigned" &&
      member.rootID === node.rootID
    ? node.rootID
    : undefined;
}

export function isDiscoveredRoot(
  node: SessionHierarchyNode | undefined,
  id: string,
): boolean {
  return discoveredRootID(node) === id;
}

/** A missing parent, cycle or omitted node is never unassigned. */
function membership(rootID?: string, task?: TaskRecord): TaskMembership {
  return !rootID ? { kind: "pending" } : task
    ? {
      kind: "assigned",
      taskID: task.id,
      taskDirectory: task.directory,
      rootID,
    }
    : { kind: "unassigned", rootID, visibility: "legacy" };
}
export interface HierarchySession {
  id: string;
  directory: string;
  parentID?: string;
  projectID?: string;
  taskCreateMarker?: string;
  hierarchy?: SessionHierarchyNode;
}

/** Index the ordered task records once; the first explicit claim wins. */
export function indexHierarchyTasks(
  tasks: readonly TaskRecord[],
): ReadonlyMap<string, TaskRecord> {
  const explicit = new Map<string, TaskRecord>();
  for (const task of tasks) {
    for (const id of task.sessions) {
      if (!explicit.has(id)) explicit.set(id, task);
    }
  }
  return explicit;
}

/** Neutral projection machinery, also usable by standalone snapshot consumers.
 * The application supplies identity, task and supervision facts. No native reads,
 * storage, UI state or second activity interpretation belongs here. */
export function projectSessionHierarchy(
  entries: readonly HierarchySession[],
  tasks: readonly TaskRecord[] | ReadonlyMap<string, TaskRecord>,
  options: {
    project?(directory: string, repoID: string | undefined, id: string): string;
    followParent?: boolean;
    mandatory?(id: string): boolean;
    pendingRoot?(root: HierarchySession): boolean;
  } = {},
): ReadonlyMap<string, SessionHierarchyNode> {
  const byID = new Map(entries.map((entry) => [entry.id, entry]));
  const projects = new Map(entries.map((entry) => [
    entry.id,
    options.project?.(entry.directory, entry.projectID, entry.id) ??
      entry.directory,
  ]));
  const explicit = "get" in tasks ? tasks : indexHierarchyTasks(tasks);
  type Family = Pick<SessionHierarchyNode, "familyID" | "rootID" | "ancestry">;
  const families = new Map<string, Family>();
  for (const entry of entries) {
    if (families.has(entry.id)) continue;
    const path: string[] = [], positions = new Map<string, number>();
    let id = entry.id, family: Family;
    while (true) {
      const known = families.get(id);
      if (known) {
        family = known;
        break;
      }
      const cycle = positions.get(id);
      if (cycle !== undefined) {
        family = {
          familyID: path.slice(cycle).sort()[0],
          ancestry: "cyclic",
        };
        break;
      }
      const current = byID.get(id);
      if (!current) {
        family = { familyID: id, ancestry: "unresolved" };
        break;
      }
      positions.set(id, path.length);
      path.push(id);
      if (!current.parentID) {
        family = { familyID: id, rootID: id, ancestry: "complete" };
        break;
      }
      id = current.parentID;
    }
    for (const id of path) families.set(id, family);
  }
  // Checkout-local display anchors are not task ownership.
  const anchors = new Map<string, string>();
  const walk = <T>(
    start: string,
    cache: Map<string, T>,
    value: (id: string) => { value: T } | undefined,
    parent: (id: string) => string | undefined,
    cycleValue: (path: string[]) => T,
  ): void => {
    const path: string[] = [], seen = new Map<string, number>();
    let id = start, result: T;
    while (true) {
      if (cache.has(id)) {
        result = cache.get(id)!;
        break;
      }
      const repeated = seen.get(id);
      if (repeated !== undefined) {
        result = cycleValue(path.slice(repeated));
        break;
      }
      seen.set(id, path.length);
      path.push(id);
      const terminal = value(id);
      if (terminal) {
        result = terminal.value;
        break;
      }
      const next = parent(id);
      if (!next) throw new Error("Hierarchy projection has no terminal");
      id = next;
    }
    for (const id of path) cache.set(id, result);
  };
  const localParent = (id: string) => {
    const parent = byID.get(id)?.parentID;
    return parent && byID.has(parent) &&
        projects.get(parent) === projects.get(id)
      ? parent
      : undefined;
  };
  for (const entry of entries) {
    walk(
      entry.id,
      anchors,
      (id) => localParent(id) ? undefined : { value: id },
      localParent,
      (cycle) => cycle.sort()[0],
    );
  }
  return new Map(entries.map((entry) => {
    const family = families.get(entry.id)!;
    const owner = family.rootID ? explicit.get(family.rootID) : undefined;
    return [entry.id, {
      ...family,
      membership: !owner && family.rootID &&
          options.pendingRoot?.(byID.get(family.rootID)!)
        ? { kind: "pending" as const }
        : membership(family.rootID, owner),
      ...(family.rootID
        ? { rootDirectory: byID.get(family.rootID)?.directory }
        : {}),
      anchorID: anchors.get(entry.id)!,
      projectDirectory: projects.get(entry.id)!,
      ...(owner
        ? {
          taskID: owner.id,
          taskDirectory: owner.directory,
          taskTitle: owner.name,
        }
        : {}),
      mandatory: options.mandatory?.(entry.id) ?? false,
      followParent: options.followParent ?? false,
    }];
  }));
}
