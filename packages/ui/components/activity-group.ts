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

export function activityGroupRenderable(
  group: ActivityGroup,
  disclosure: () => Pick<DisclosureState, "open" | "chosen">,
  hasContent = activityGroupHasContent(group),
): boolean {
  if (!hasContent) return false;
  if (!group.silent) return true;
  const { open, chosen } = disclosure();
  return open() || chosen();
}
