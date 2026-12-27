// SPDX-License-Identifier: LGPL-3.0-only
import { type ProjectPlacement, projectPlacement } from "@otk/protocol";
import type { InboxProject } from "./inbox.ts";
export { type ProjectPlacement, projectPlacement };

/** Source provenance never decides presentation groups. */
export function projectGroup(
  project: Pick<InboxProject, "group" | "source" | "inactive" | "section">,
): "active" | "discovered" | "inactive" | "archived" {
  return (project.section === "live" ? "active" : project.section) ??
    project.group ??
    (project.inactive
      ? "inactive"
      : project.source === "template"
      ? "discovered"
      : "active");
}

type RowPlacement = ProjectPlacement & {
  group: "active" | Exclude<ProjectPlacement["section"], "live">;
  inactive: boolean;
  inactivePolicy?: boolean;
};

function rowPlacement(
  placement: ProjectPlacement,
  policy: boolean,
  inactive: boolean,
): RowPlacement {
  return {
    ...placement,
    group: placement.section === "live" ? "active" : placement.section,
    inactive,
    ...(inactive !== policy ? { inactivePolicy: policy } : {}),
  };
}

export function placeProjectRow(
  facts: Parameters<typeof projectPlacement>[0],
): RowPlacement {
  const placement = projectPlacement(facts);
  return rowPlacement(
    placement,
    facts.inactive,
    placement.section === "inactive" ||
      (placement.section === "archived" && facts.inactive &&
        facts.status === "none"),
  );
}

/** Live children need their parent for context. Archived or inactive children
 * cannot lift a quiet inactive parent back into Active. */
export function projectBranchPlacement(
  parent: Partial<RowPlacement>,
  children: readonly Partial<RowPlacement>[],
): RowPlacement | undefined {
  if (
    parent.section !== "inactive" ||
    !children.some((child) =>
      child.section === "live" && !(child.inactivePolicy ?? child.inactive)
    )
  ) return;
  return rowPlacement(
    { section: "live", annotation: parent.annotation },
    parent.inactivePolicy ?? parent.inactive ?? false,
    false,
  );
}
