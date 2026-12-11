// SPDX-License-Identifier: LGPL-3.0-only
import type { PermissionOption } from "@otk/protocol";

export const standardPermissionOptions = [
  { id: "once", label: "Allow once", kind: "allow_once" },
  { id: "always", label: "Always allow", kind: "allow_always" },
  { id: "reject", label: "Reject", kind: "reject_once" },
] as const satisfies readonly PermissionOption[];

export const customPermissionOptions = [
  { id: "grant-simple", label: "Allow this one action", kind: "allow_once" },
  {
    id: "grant-scoped",
    label: "Allow with narrower scope",
    kind: "allow_once",
  },
  { id: "grant-thread", label: "Allow for this thread", kind: "allow_always" },
  { id: "do-not-run", label: "Deny this action", kind: "reject_once" },
] as const satisfies readonly PermissionOption[];
