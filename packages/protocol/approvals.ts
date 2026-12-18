// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestMetadata } from "./request-metadata.ts";
export const ACTIVITY_PAGE_SIZE = 100;
export const approvalsRequestMetadata: Readonly<
  Record<string, RequestMetadata>
> = {
  "permission.auto": { kind: "mutation", pending: "Saving auto-approve" },
  "permission.preview": {
    kind: "read",
    pending: "Loading project permission policy",
  },
  "permission.project.get": {
    kind: "read",
    pending: "Loading project permission policy",
  },
  "permission.project.set": {
    kind: "mutation",
    pending: "Saving project permission policy",
    presentation: "feature-owned",
  },
  "permission.activity": { kind: "read", pending: "Loading activity" },
};
import type { PermissionOption, PermissionRequest } from "./content.ts";
import type { PublicFailure } from "./requests.ts";
import type { ProjectEditTarget } from "./project-edit.ts";

/** The native adapter owns permission decisions. This allows automatic replies to its asks. */
export type ApprovalDecision =
  & { enabled: boolean }
  & (
    | { scope: "session" | "project"; id: string }
    | { scope: "default"; id?: undefined }
  );
export interface ApprovalSnapshot {
  /** Legacy receipt compatibility: explicit session enables only. */
  enabled: string[];
  revision: number;
  decisions?: Record<string, ApprovalDecision>;
  /** Effective appearance if the session override is removed. Not authorization. */
  projectFallbacks?: Record<string, boolean>;
  projectRevision?: number;
}
export interface PermissionPreview {
  ready: boolean;
  effective: boolean;
  projectEnabled: boolean | null;
  unresolved?: string;
}
/** Policy at task placement, for painting until the scoped approvals frame arrives. */
export interface CreatedSessionApproval {
  selected: boolean | null;
  effective: boolean;
  projectEnabled: boolean | null;
}
export interface ApprovalRequestReceipts {
  "approval-policy": { enabled: string[]; revision: number };
  "approval-project-policy": { enabled: boolean };
}
export interface PermissionActivity {
  id: number;
  request: PermissionRequest;
  /** Historical journal class, not an adapter option ID. */
  reply: "once" | "always" | "reject" | "option";
  /** Exact adapter choice for an option with no known journal class. */
  optionId?: string;
  source: "manual" | "auto";
  owner?: string;
  rule?: ApprovalDecision;
  message?: string;
  time: number;
  outcome: "started" | "confirmed" | "failed";
  error?: string;
  /** Producer-selected public facts; error remains a legacy diagnostic field. */
  failure?: PublicFailure;
}

/** Journal rows retain the same durable classes, independent of native IDs. */
export function permissionActivityReply(
  kind: PermissionOption["kind"],
): PermissionActivity["reply"] {
  switch (kind) {
    case "allow_once":
      return "once";
    case "allow_always":
      return "always";
    case "reject_once":
    case "reject_always":
      return "reject";
    default:
      return "option";
  }
}

/** An automatic or one-click grant must be a single, unambiguous immediate choice. */
export function allowOnceOption(
  options: readonly PermissionOption[],
): PermissionOption | undefined {
  const grants = options.filter((option) => option.kind === "allow_once");
  return grants.length === 1 ? grants[0] : undefined;
}
export interface PermissionActivityPage {
  entries: PermissionActivity[];
  before?: number;
}
export interface ApprovalRpcMethods {
  "permission.auto": {
    params: { sessionID: string; enabled: boolean | null };
    result: ApprovalRequestReceipts["approval-policy"];
  };
  "permission.preview": {
    params: { directory: string; instance?: string };
    result: PermissionPreview;
  };
  "permission.project.get": {
    params: ProjectEditTarget & { instance?: string };
    result: { enabled: boolean };
  };
  "permission.project.set": {
    params: ProjectEditTarget & {
      instance?: string;
      enabled: boolean;
      expected: boolean;
    };
    result: { enabled: boolean };
  };
  "permission.activity": {
    params: { sessionID: string; before?: number };
    result: PermissionActivityPage;
  };
}
/** Helpers inherit; only a writable root session can own an explicit policy. */
export function canAutoApprove(
  session: { parentID?: string; deleted?: unknown } | undefined,
): boolean {
  return !!session && !session.parentID && !session.deleted;
}
