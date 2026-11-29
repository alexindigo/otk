// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import type { RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import { readExecution } from "../requests/policies.ts";
import { sessionCapability } from "./session-capability.ts";
export function register(rpc: RpcRegistry, standalone?: Harness): void {
  if (standalone && !standalone.capabilities.usage) return;
  rpc.register("usage.get", {
    legacyCapability: "usage",
    execution: readExecution((p: { sessionID: string; turnID: string }) => ({
      sessionID: p.sessionID,
      resource: p.turnID,
    })),
    params: (p) => ({ sessionID: sessionID(p)!, turnID: text(p, "turnID")! }),
    handler: (ctx, p) =>
      sessionCapability(ctx, p.sessionID, "usage").getUsage(
        p.sessionID,
        p.turnID,
        ctx.execution?.signal,
      ),
  });
}
