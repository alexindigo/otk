// SPDX-License-Identifier: LGPL-3.0-only
import type { ContextAction, TaskCrumb } from "@otk/client";

/** Neighbor decisions belong to this snapshot, never a keyed child's old index. */
export function breadcrumbRows<T extends TaskCrumb>(
  crumbs: readonly T[],
) {
  return crumbs.map((crumb, index) => ({
    ...crumb,
    key: crumb.id,
    first: index === 0,
  }));
}

/** Preserve the hub's exact action identity while projecting separators. */
export function commandRows(actions: readonly ContextAction[]) {
  return commandRowGroups([actions])[0] ?? [];
}

export function commandRowGroups(
  groups: readonly (readonly ContextAction[])[],
) {
  let previous: ContextAction | undefined;
  return groups.filter((group) => group.length).map((group) =>
    group.map((action, index) => {
      const boundary = !previous
        ? undefined
        : index === 0
        ? "target"
        : previous.group !== action.group
        ? "action"
        : action.destructive && !previous.destructive
        ? "destructive"
        : undefined;
      previous = action;
      return { action, boundary, separator: boundary !== undefined };
    })
  );
}
