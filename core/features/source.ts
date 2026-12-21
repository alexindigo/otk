// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import type { RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import { readExecution } from "../requests/policies.ts";
import { sessionCapability } from "./session-capability.ts";
export function register(rpc: RpcRegistry, standalone?: Harness): void {
  if (standalone && !standalone.capabilities.source) return;
  rpc.register("source.get", {
    legacyCapability: "source",
    execution: readExecution((p: { sessionID: string; ref: string }) => ({
      sessionID: p.sessionID,
      resource: p.ref,
    })),
    params: (p) => ({ sessionID: sessionID(p)!, ref: text(p, "ref")! }),
    handler: (ctx, p) =>
      sessionCapability(ctx, p.sessionID, "source").getSource(
        p.sessionID,
        p.ref,
        ctx.execution?.signal,
      ),
  });
}
