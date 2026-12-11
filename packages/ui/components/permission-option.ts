// SPDX-License-Identifier: LGPL-3.0-only
import type { PermissionActivity, PermissionOption } from "@otk/protocol";

export function permissionActivityAction(
  entry: Pick<PermissionActivity, "reply" | "optionId"> & {
    request: Pick<PermissionActivity["request"], "options">;
  },
): string {
  switch (entry.reply) {
    case "reject":
      return "Reject";
    case "always":
      return "Allow always";
    case "once":
      return "Allow once";
    case "option":
      return entry.request.options?.find(function selected(option) {
        return option.id === entry.optionId;
      })?.label ?? "Option selected";
  }
}

export function permissionMode(
  option?: PermissionOption,
): "normal" | "always" | "reject" {
  switch (option?.kind) {
    case "allow_always":
      return "always";
    case "reject_once":
    case "reject_always":
      return "reject";
    default:
      return "normal";
  }
}

export function permissionPrimaryLabel(
  first?: PermissionOption,
  reviewed?: PermissionOption,
): string {
  if (!reviewed) return first?.label ?? "";
  if (reviewed.kind === "allow_always" && reviewed.label === "Always allow") {
    return "Confirm allow always";
  }
  if (reviewed.kind === "reject_once" && reviewed.label === "Reject") {
    return "Reject request";
  }
  return reviewed.label;
}
