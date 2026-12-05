// SPDX-License-Identifier: LGPL-3.0-only
import type { ContextAction } from "@otk/client";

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
