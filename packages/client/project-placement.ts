// SPDX-License-Identifier: LGPL-3.0-only
import {
  effectiveProjectInactive,
  type ProjectPlacement,
  projectPlacement,
  type ProjectStatus,
} from "@otk/protocol";
import type { InboxProject } from "./inbox.ts";
export { effectiveProjectInactive, type ProjectPlacement, projectPlacement };
export { contributingProjectLeaves, isCheckoutArchived } from "@otk/protocol";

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
  const effectivePolicy = effectiveProjectInactive({
    topology: facts.lifecycle?.topology,
    inactive: facts.inactive,
    policy: facts.policy,
    parentInactive: facts.parentInactive,
  });
  const policy = placement.section === "discovered"
    ? facts.inactive
    : effectivePolicy || facts.inactive;
  return rowPlacement(
    placement,
    policy,
    placement.section === "inactive" ||
      (placement.section === "archived" && effectivePolicy &&
        facts.status === "none"),
  );
}

/** True when a child checkout legitimately needs its inactive parent in Active:
 * either the child has live/unseen attention (Axiom 1) or it is explicitly
 * active (Axiom 3). Quiet archived or inactive children never lift the parent. */
export function childLiftsInactiveParent(
  child: Partial<RowPlacement> & { status?: ProjectStatus },
): boolean {
  if (child.section !== "live") return false;
  if (child.status !== undefined && child.status !== "none") return true;
  return !(child.inactivePolicy ?? child.inactive);
}

/** Live children need their parent for context. Archived or quiet inactive
 * children cannot lift a quiet inactive parent back into Active. */
export function projectBranchPlacement(
  parent: Partial<RowPlacement>,
  children: readonly (Partial<RowPlacement> & { status?: ProjectStatus })[],
): RowPlacement | undefined {
  if (
    parent.section !== "inactive" ||
    !children.some(childLiftsInactiveParent)
  ) return;
  return rowPlacement(
    { section: "live", annotation: parent.annotation },
    parent.inactivePolicy ?? parent.inactive ?? false,
    false,
  );
}
