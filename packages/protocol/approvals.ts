// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestMetadata } from "./request-metadata.ts";
export const ACTIVITY_PAGE_SIZE = 100;
export const approvalsRequestMetadata: Readonly<
  Record<string, RequestMetadata>
> = {
  "permission.auto": { kind: "mutation", pending: "Saving auto-approve" },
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
import type { PermissionReply } from "./rpc.ts";
import type { PermissionRequest } from "./content.ts";
import type { PublicFailure } from "./requests.ts";
import type { ProjectEditTarget } from "./project-edit.ts";

/** OpenCode owns allow/block. This is the answer to a native ask. */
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
export interface ApprovalRequestReceipts {
  "approval-policy": { enabled: string[]; revision: number };
  "approval-project-policy": { enabled: boolean };
}
export interface PermissionActivity {
  id: number;
  request: PermissionRequest;
  reply: PermissionReply["reply"];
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
export interface PermissionActivityPage {
  entries: PermissionActivity[];
  before?: number;
}
export interface ApprovalRpcMethods {
  "permission.auto": {
    params: { sessionID: string; enabled: boolean | null };
    result: ApprovalRequestReceipts["approval-policy"];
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
