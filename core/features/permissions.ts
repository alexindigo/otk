// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import type { PermissionReply, PermissionReplyJournal } from "@otk/protocol";
import type { RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import { nativeEffect, readExecution } from "../requests/policies.ts";
import { completionReceipt } from "./session-receipts.ts";
import { capability as requirePort } from "./session-capability.ts";
import type { RequestHandles } from "./request-handles.ts";
import { pendingRead } from "./pending-read.ts";
import { replyCustody } from "./reply-custody.ts";

export function register(
  rpc: RpcRegistry,
  harness: Harness,
  reply?: PermissionReplyJournal,
  handles?: RequestHandles,
): void {
  if (
    !harness.capabilities.permissions && !handles?.qualified &&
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
  });
  rpc.register("permission.list", {
    legacyCapability: "permissions",
    execution: readExecution((id: string) => ({ sessionID: id })),
    params: (p) => sessionID(p)!,
    handler: async (ctx, id) => {
      const target = ctx.sessionTarget(id);
      const owner = target.sessionAdmission;
      const port = requirePort(target, "permissions");
      const rows = await pendingRead(
        ctx,
        target,
        (signal) =>
          (port.currentPermissions ?? port.listPermissions)(id, signal),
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
      const reply = p.reply;
      if (reply !== "once" && reply !== "always" && reply !== "reject") {
        throw new HarnessError("params", "Invalid permission reply");
      }
      return {
        sessionID: sessionID(p)!,
        requestID: text(p, "requestID")!,
        reply,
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
      const current = port.currentPermissions;
      const request = current
        ? (await pendingRead(
          ctx,
          target,
          (signal) => current(input.sessionID, signal),
          true,
        )).find((row) =>
          row.id === input.requestID && row.sessionID === input.sessionID
        )
        : undefined;
      if (current && !request) {
        throw new HarnessError("permission", "Permission is no longer pending");
      }
      return nativeEffect(ctx, async (operation) => {
        await (reply
          ? reply(input, operation, request)
          : port.replyPermission(input, operation));
        return null;
      }, receipt);
    },
  });
}
