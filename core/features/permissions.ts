// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import type {
  OperationContext,
  PermissionReply,
  PermissionReplyJournal,
} from "@otk/protocol";
import type { RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import { nativeEffect, readExecution } from "../requests/policies.ts";
import { completionReceipt } from "./session-receipts.ts";
import { capability as requirePort } from "./session-capability.ts";
import type { RequestHandles } from "./request-handles.ts";
import { replyCustody } from "./reply-custody.ts";
import {
  hostsReportedReads,
  reportedPermissions,
  reportedReads,
} from "../reports/reads.ts";

export function register(
  rpc: RpcRegistry,
  harness: Harness,
  reply?: PermissionReplyJournal,
  handles?: RequestHandles,
  unsettle?: (
    input: { sessionID: string; requestID: string },
    operation: OperationContext,
  ) => void,
): void {
  const reports = hostsReportedReads(harness.core);
  if (
    !reports && !harness.capabilities.permissions && !handles?.qualified &&
    !handles?.instances.expandable
  ) return;
  const receipt = completionReceipt("permission-replied");
  const custody = replyCustody({
    scope: (p: PermissionReply) => ({
      sessionID: p.sessionID,
      resource: p.requestID,
    }),
    completion: "permission-replied",
    capture: (p) => ({ ...p, method: "permission.reply" }),
    handles,
    journal: reply,
    unsettle,
  });
  rpc.register("permission.list", {
    legacyCapability: reports ? undefined : "permissions",
    execution: readExecution((id: string) => ({ sessionID: id })),
    params: (p) => sessionID(p)!,
    handler: async (ctx, id) => {
      const target = ctx.sessionTarget(id);
      const owner = target.sessionAdmission;
      const reads = reportedReads(target.harness.core);
      if (reads) {
        await reads.ensureRequestCoverage?.(
          id,
          "permission",
          ctx.execution?.signal,
        );
      }
      const rows = reportedPermissions(target.harness.core, id) ??
        await requirePort(target, "permissions").listPermissions(
          id,
          ctx.execution?.signal,
          true,
        );
      return handles?.qualified && owner
        ? rows.filter((row) => owner.owns(row.sessionID)).map((row) => ({
          ...row,
          id: handles.id(owner, "permission", row.id),
        }))
        : rows;
    },
  });
  rpc.register("permission.reply", {
    legacyCapability: "permissions",
    execution: custody.policy,
    params(p): PermissionReply {
      const optionId = p.optionId;
      if (typeof optionId !== "string" || !optionId.length) {
        throw new HarnessError("params", "Invalid permission reply");
      }
      return {
        sessionID: sessionID(p)!,
        requestID: text(p, "requestID")!,
        optionId,
        message: text(p, "message", true),
      };
    },
    handler: async (ctx, input) => {
      const owned = await custody.admitted(ctx);
      if (owned) return owned.result;
      const target = ctx.sessionTarget(input.sessionID);
      await ctx.execution?.requireNativeReady?.(target);
      const port = requirePort(target, "permissions");
      if (handles?.qualified) {
        const route = handles.route(ctx, "permission", input.requestID);
        if (route.instance !== target.sessionAdmission?.instanceID) {
          throw new HarnessError(
            "permission",
            "The permission does not belong to this session's harness",
          );
        }
        input = { ...input, requestID: route.id };
      }
      return nativeEffect(ctx, async (operation) => {
        await (reply
          ? reply(input, operation)
          : port.replyPermission(input, operation));
        return null;
      }, receipt);
    },
  });
}
