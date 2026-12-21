// SPDX-License-Identifier: LGPL-3.0-only
import { OperationFailure } from "@otk/protocol";
import { RoutedHarnessFailure } from "../requests/harness-failure.ts";
import type { RpcContext, SessionTarget } from "../ws/registry.ts";

/** Pending inventory is valid only for the ready native generation that read it. */
export async function pendingRead<T>(
  ctx: RpcContext,
  target: SessionTarget,
  read: (signal?: AbortSignal) => Promise<T>,
  beforeReply = false,
): Promise<T> {
  const { instances } = ctx.sessionReads;
  const runtime = target.sessionAdmission
    ? instances?.get(target.sessionAdmission.instanceID)
    : instances?.default;
  const execution = ctx.execution;
  const generation = runtime?.providerGeneration;
  async function check() {
    if (beforeReply) await execution?.requireNativeReady?.(target);
    if (
      runtime &&
      (!runtime.nativeReady || runtime.providerGeneration !== generation)
    ) {
      throw new RoutedHarnessFailure(
        runtime.descriptor.id,
        new OperationFailure("unavailable", "native.unavailable", undefined),
      );
    }
  }
  await check();
  try {
    const pending = read(execution?.signal);
    return await (execution?.wait?.(pending) ?? pending);
  } finally {
    await check();
  }
}
