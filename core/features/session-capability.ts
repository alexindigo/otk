// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError, requireCapability } from "@otk/harness";
import type {
  CapabilityName,
  ContentSession,
  OperationContext,
} from "@otk/protocol";
import type { RequestRecord } from "@otk/store";
import {
  assertSessionAllowed,
  assertSessionClaimed,
  foreignSession,
} from "../index/ownership.ts";
import { qualifySession } from "../index/session-history.ts";
import { type MetadataReceipt, nativeEffect } from "../requests/policies.ts";
import type { RpcContext, SessionTarget } from "../ws/registry.ts";

export function capability<K extends CapabilityName>(
  target: SessionTarget,
  name: K,
) {
  return requireCapability(target.harness.capabilities, name);
}

export function sessionCapability<K extends CapabilityName>(
  ctx: RpcContext,
  id: string,
  name: K,
) {
  return capability(ctx.sessionTarget(id), name);
}

export function unsupported(operation: string): never {
  throw new HarnessError(
    "capability",
    `Harness capability unavailable: ${operation}`,
  );
}

/** Prove a cold singleton target before dispatch. Its durable session claim
 * pins recovery too; never claim from the supplied ID alone. */
export async function sessionEffect<R>(
  ctx: RpcContext,
  target: SessionTarget,
  id: string,
  run: (operation?: OperationContext) => Promise<R>,
  receipt: MetadataReceipt<R>,
): Promise<R> {
  const { sessionAdmission: admission } = target;
  const signal = ctx.execution?.signal;
  const check = () => {
    signal?.throwIfAborted();
    if (admission) assertSessionAllowed(admission, id);
  };
  await ctx.execution?.requireNativeReady?.(target);
  check();
  if (ctx.execution && admission && !admission.owns(id)) {
    const pending = ctx.sessionReads.for(target).identities([id], signal);
    const rows = await (ctx.execution.wait?.(pending) ?? pending);
    check();
    const row = rows.find((row) => row.id === id);
    if (!row) {
      const failure = new HarnessError(
        "session",
        "That session is no longer available.",
      );
      failure.cause = new Error(
        `No native identity for ${id} on instance ${admission.instanceID}`,
      );
      throw failure;
    }
    assertSessionClaimed(admission, row.id, row.parentID);
  }
  const result = await nativeEffect(ctx, (operation) => {
    check();
    return run(operation);
  }, receipt);
  // Only session-valued effects carry a revert record; receipts stay native.
  return result && typeof result === "object" && "revert" in result
    ? qualifySession(
      admission?.instanceID,
      result as R & Pick<ContentSession, "revert">,
    )
    : result;
}

/** Recover against the admitted session, never a mutable view or placement. */
export function recoveryTarget(
  ctx: RpcContext,
  record: Readonly<RequestRecord>,
  witness?: string,
): SessionTarget {
  const id = record.scope_session;
  if (!id || witness !== undefined && witness !== id) foreignSession();
  return ctx.sessionTarget(id);
}
