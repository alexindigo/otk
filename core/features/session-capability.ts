// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError, requireCapability } from "@otk/harness";
import type { CapabilityName } from "@otk/protocol";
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
