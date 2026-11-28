// SPDX-License-Identifier: LGPL-3.0-only
import {
  isAssignedTaskRoot,
  legacyUnassignedRoot,
  type SessionHierarchyNode,
} from "./session-hierarchy.ts";
import type { SessionStructure } from "./session-list.ts";
import type { TaskRecord } from "./inbox.ts";

export interface TabGroup {
  kind: "task" | "session";
  id: string;
  /** Record eligibility, independent of visibility state and destinations. */
  launchable: boolean;
  roots: string[];
  members: string[];
}
export interface TabGroups {
  owners: ReadonlyMap<string, TabGroup>;
  groups: readonly TabGroup[];
}

/** Group published membership, without interpreting a parent, task anchor or
 * absence of publication as a membership verdict. */
export function publishedTaskGroups(
  entries: readonly SessionStructure[],
  tasks: readonly TaskRecord[],
  hierarchy?: ReadonlyMap<string, SessionHierarchyNode>,
): TabGroups {
  const owners = new Map<string, TabGroup>();
  const saved = new Map<string, TabGroup>();
  const legacy = new Map<string, TabGroup>();
  const nodes = new Map(
    entries.map((
      entry,
    ) => [entry.id, hierarchy?.get(entry.id) ?? entry.hierarchy]),
  );
  for (const task of tasks) {
    const anchor = (id: string) => hierarchy?.get(id) ?? nodes.get(id);
    const roots = task.sessions.filter((id) =>
      isAssignedTaskRoot(anchor(id), id, task.id)
    );
    const hasHelper = task.sessions.some((id) => {
      const node = anchor(id);
      return node?.ancestry === "complete" && !!node.rootID &&
        node.rootID !== id;
    });
    // Unknown anchors don't erase evidence of a legacy helper-only record.
    saved.set(task.id, {
      kind: "task",
      id: task.id,
      launchable: roots.length > 0 || !hasHelper,
      roots,
      members: [],
    });
  }
  for (const entry of entries) {
    const member = nodes.get(entry.id)?.membership;
    let group: TabGroup | undefined;
    if (member?.kind === "assigned") group = saved.get(member.taskID);
    else {
      const id = legacyUnassignedRoot(member);
      if (!id) continue;
      group = legacy.get(id);
      if (!group && nodes.has(id)) {
        group = {
          kind: "session",
          id,
          launchable: true,
          roots: [id],
          members: [],
        };
        legacy.set(id, group);
      }
    }
    if (group) {
      owners.set(entry.id, group);
      group.members.push(entry.id);
    }
  }
  return { owners, groups: [...saved.values(), ...legacy.values()] };
}
