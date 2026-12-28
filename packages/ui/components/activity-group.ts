// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityGroup,
  DisclosureContextInput,
  DisclosureState,
} from "@otk/client";
import type { Preferences } from "@otk/protocol";

export function activityGroupDisclosure(
  group: ActivityGroup,
  prefs: () => Preferences,
  kind?: "revert",
): {
  kind: "revert" | "silent" | "activity";
  input: DisclosureContextInput;
} {
  return {
    kind: kind ?? (group.silent ? "silent" : "activity"),
    input: { category: group.category ?? "record", prefs },
  };
}

export function activityGroupHasContent(group: ActivityGroup): boolean {
  return !!(group.members.length || group.breakouts?.length);
}

/** Outgoing user-sent intervals render their right-aligned records directly,
 * never behind a generic collapsed interval heading or on the assistant rail. */
export function activityGroupDirectOutgoing(
  group: Pick<ActivityGroup, "interval" | "direction">,
): boolean {
  return !!group.interval && group.direction === "outgoing";
}

/** Whether an interval group uses the left assistant TurnPath spine. */
export function activityGroupUsesSpine(
  group: Pick<ActivityGroup, "direction">,
  stopCount: number,
): boolean {
  return group.direction !== "outgoing" && stopCount > 0;
}

export function activityGroupRenderable(
  group: ActivityGroup,
  disclosure: () => Pick<DisclosureState, "open" | "chosen">,
  frame?: {
    admitted?: true;
    hasContent?(): boolean;
    collapsible?: boolean;
  },
): boolean {
  // Admission by the row owner is final. Body availability controls only
  // the disclosure, not whether an admitted frame has anything to paint.
  if (frame?.admitted) return true;
  if (
    !(frame?.hasContent?.() ?? activityGroupHasContent(group)) &&
    frame?.collapsible !== false
  ) return false;
  if (!group.silent) return true;
  const { open, chosen } = disclosure();
  return open() || chosen();
}
