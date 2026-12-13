// SPDX-License-Identifier: LGPL-3.0-only
import { OperationFailure } from "@otk/protocol";
import type { RequestRecord } from "@otk/store";
import {
  NativeReadinessPending,
  RoutedHarnessFailure,
} from "../requests/harness-failure.ts";
import type { RpcContext, SessionTarget } from "../ws/registry.ts";

/** A pre-dispatch retry also retains a previously selected instance. */
export function pinTarget(
  ctx: RpcContext,
  select: () => SessionTarget,
): SessionTarget {
  if (ctx.execution?.instanceID) {
    return ctx.instanceTarget(ctx.execution.instanceID);
  }
  const target = select();
  if (target.sessionAdmission) {
    ctx.execution?.pinInstance?.(target.sessionAdmission.instanceID);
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

/** Post-dispatch reconciliation reads only through the receipt's pinned
 * owner. Before that owner is ready, or when its read loses the native
 * connection, the failure is routed to it, so the coordinator parks the
 * request on that owner's readiness edge instead of stranding it. */
export async function readReceiptOwner<T>(
  ctx: RpcContext,
  record: Readonly<RequestRecord>,
  read: (target: SessionTarget) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const target = receiptTarget(ctx, record);
  const instanceID = target.sessionAdmission?.instanceID;
  const owner = instanceID === undefined
    ? undefined
    : ctx.sessionReads.instances?.get(instanceID);
  if (!owner) return await read(target);
  if (!owner.nativeReady) throw new NativeReadinessPending(instanceID!);
  try {
    return await read(target);
  } catch (error) {
    if (
      error instanceof OperationFailure && error.outcome === "unavailable" &&
      !(error instanceof RoutedHarnessFailure)
    ) throw new RoutedHarnessFailure(instanceID!, error);
    throw error;
  }
}
