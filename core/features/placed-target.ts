// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestRecord } from "@otk/store";
import type { RpcContext, SessionTarget } from "../ws/registry.ts";

/** A pre-dispatch retry also retains a previously selected instance. */
export async function pinTarget(
  ctx: RpcContext,
  select: () => SessionTarget,
): Promise<SessionTarget> {
  if (ctx.execution?.instanceID) {
    return ctx.instanceTarget(ctx.execution.instanceID);
  }
  const target = select();
  if (target.sessionAdmission) {
    await ctx.execution?.pinInstance?.(target.sessionAdmission.instanceID);
  }
  return target;
}

/** Pre-migration receipts ran on the legacy instance. Never consult placement. */
export function receiptTarget(
  ctx: RpcContext,
  record: Readonly<RequestRecord>,
): SessionTarget {
  return ctx.instanceTarget(record.scope_instance ?? undefined);
}
