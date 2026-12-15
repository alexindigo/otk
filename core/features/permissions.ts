// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import type { OperationContext, PermissionReply } from "@otk/protocol";
import type { RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import {
  nativeEffect,
  nativeExecution,
  readExecution,
} from "../requests/policies.ts";
import { completionReceipt } from "./session-receipts.ts";
import { capability as requirePort } from "./session-capability.ts";
import type { RequestHandles } from "./request-handles.ts";
import { hostsReportedReads, reportedReads } from "../reports/reads.ts";

export function register(
  rpc: RpcRegistry,
  harness: Harness,
  reply?: (
    input: PermissionReply,
    operation?: OperationContext,
  ) => Promise<void>,
  handles?: RequestHandles,
): void {
  const reports = hostsReportedReads(harness.core);
  if (
    !reports && !harness.capabilities.permissions && !handles?.qualified &&
    !handles?.instances.expandable
  ) return;
  const receipt = completionReceipt("permission-replied");
  rpc.register("permission.list", {
    legacyCapability: reports ? undefined : "permissions",
    execution: readExecution((id: string) => ({ sessionID: id })),
    params: (p) => sessionID(p)!,
    handler: async (ctx, id) => {
      const target = ctx.sessionTarget(id);
      const reads = reportedReads(target.harness.core);
      if (reads) {
        await reads.ensureRequestCoverage?.(
          id,
          "permission",
          ctx.execution?.signal,
        );
      }
      const retained = reads?.requestViews(id);
      const rows = retained
        ? retained.flatMap(function permission(op) {
          return op.op === "permission.upsert" ? [op.request] : [];
        })
        : await requirePort(target, "permissions").listPermissions(
          id,
          ctx.execution?.signal,
        );
      const owner = target.sessionAdmission;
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
    execution: nativeExecution(
      (p: PermissionReply) => ({
        sessionID: p.sessionID,
        resource: p.requestID,
      }),
      receipt,
    ),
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
    handler: (ctx, input) => {
      const target = ctx.sessionTarget(input.sessionID);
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
