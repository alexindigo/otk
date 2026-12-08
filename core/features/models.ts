// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import type { RpcRegistry } from "../ws/registry.ts";
import { sessionID } from "../ws/params.ts";
import { readExecution } from "../requests/policies.ts";
import { sessionCapability } from "./session-capability.ts";

export function register(rpc: RpcRegistry, standalone?: Harness): void {
  if (standalone && !standalone.capabilities.models) return;
  rpc.register("models.list", {
    legacyCapability: "models",
    execution: readExecution((id: string) => ({ sessionID: id }), true),
    params: (p) => sessionID(p)!,
    handler: (ctx, id) =>
      sessionCapability(ctx, id, "models").listModels(
        id,
        ctx.execution?.signal,
      ),
  });
}
