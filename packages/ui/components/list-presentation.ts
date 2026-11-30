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

/** Each adjacent pair can contribute one separator, whatever the reason. */
export function commandRows(groups: readonly (readonly ContextAction[])[]) {
  return groups.filter((actions) => actions.length).map((actions, group) =>
    actions.map((action, index) => {
      const previous = actions[index - 1];
      return {
        action,
        separator: previous
          ? action.group !== previous.group ||
            (action.destructive && !previous.destructive)
          : group > 0,
      };
    })
  );
}
