// SPDX-License-Identifier: LGPL-3.0-only
import type { PermissionRequest } from "../content.ts";
import type { PermissionReply } from "../rpc.ts";
import type { OperationContext } from "../requests.ts";
export interface PermissionsCapability {
  pendingReply?:
    & import("../pending-reply.ts").PendingReplyPort<PermissionRequest>
    & {
      /** Exact event/inventory evidence in the current native generation. */
      observed(identity: import("../pending-reply.ts").PendingReplyIdentity):
        | PermissionRequest
        | undefined;
    };
  replyPermission(
    input: PermissionReply,
    operation?: OperationContext,
    /** Automatic replies must verify native settlement before confirming. */
    verifySettlement?: true,
  ): Promise<void>;
  listPermissions(
    sessionID: string,
    signal?: AbortSignal,
    /** Do not wait for optional decoration of the retained projection. */
    retained?: true,
  ): Promise<PermissionRequest[]>;
  /** Live inventory evidence, rather than the stream's retained projection. */
  currentPermissions?(
    sessionID: string,
    signal?: AbortSignal,
  ): Promise<PermissionRequest[]>;
}
export interface PermissionsCapabilities {
  permissions: PermissionsCapability;
}
export const legacyPermissionsCapabilities:
  readonly (keyof PermissionsCapabilities)[] = ["permissions"];
