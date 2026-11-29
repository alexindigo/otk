// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import type { RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import { readExecution } from "../requests/policies.ts";
import { sessionCapability } from "./session-capability.ts";

export function register(rpc: RpcRegistry, standalone?: Harness): void {
  if (standalone && !standalone.capabilities.files) return;
  rpc.register("find.files", {
    legacyCapability: "files",
    execution: readExecution((p: { sessionID: string }) => ({
      sessionID: p.sessionID,
    })),
    params: (p) => ({
      sessionID: sessionID(p)!,
      query: text(p, "query", true) ?? "",
    }),
    handler: (ctx, p) =>
      sessionCapability(ctx, p.sessionID, "files").findFiles(
        p.sessionID,
        p.query,
        ctx.execution?.signal,
      ),
  });
}
