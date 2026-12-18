// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import { type DigestsCapability, isSessionID } from "@otk/protocol";
import { text } from "../ws/params.ts";
import type { RpcRegistry } from "../ws/registry.ts";
import { projectPath } from "./project-scan.ts";
export function registerDigests(rpc: RpcRegistry, _harness?: Harness): void {
  const scopes = new Map<string, Set<DigestsCapability>>();
  rpc.register("digests.scope", {
    legacyCapability: "digests",
    execution: {
      kind: "lease",
      scope: (p: { directory?: string; sessions: string[] }) => ({
        directory: p.directory,
      }),
      receipt: () => undefined,
      // A reattachment settles the old receipt; only a fresh connection intent
      // may apply its current demand. The old socket owns its release callback.
      recover: () => Promise.resolve({ state: "complete", result: null }),
    },
    params(p) {
      if (
        !Array.isArray(p.sessions) || !p.sessions.every(isSessionID) ||
        new Set(p.sessions).size !== p.sessions.length
      ) throw new HarnessError("params", "Expected unique qualified sessions");
      const directory = p.directory === undefined
        ? undefined
        : projectPath(text(p, "directory")!);
      return { directory, sessions: p.sessions as string[] };
    },
    semanticKey: ({ directory, sessions }) =>
      JSON.stringify([directory ?? null, sessions]),
    handler(ctx, value) {
      const request = ctx.request;
      if (!request || request.signal.aborted) {
        throw new HarnessError(
          "request",
          "Visible scope requires a live connection lifetime",
        );
      }
      const targets = ctx.instanceTargets();
      const partition = new Map<DigestsCapability, string[]>();
      if (targets.length === 1) {
        const port = targets[0].harness.capabilities.digests;
        if (port) partition.set(port, value.sessions);
      } else {
        const ports = new Map(
          targets.flatMap(({ harness, sessionAdmission }) =>
            sessionAdmission?.active() && harness.capabilities.digests
              ? [
                [
                  sessionAdmission.instanceID,
                  harness.capabilities.digests,
                ] as const,
              ]
              : []
          ),
        );
        const owners = ctx.sessionReads.ownership;
        for (const id of value.sessions) {
          const owner = owners?.get(id);
          const port = owner === undefined ? undefined : ports.get(owner);
          if (!port) continue;
          let sessions = partition.get(port);
          if (!sessions) partition.set(port, sessions = []);
          sessions.push(id);
        }
      }
      let current = scopes.get(request.id);
      if (!current) {
        scopes.set(request.id, current = new Set());
        request.defer(() => {
          scopes.delete(request.id);
          for (const port of current!) port.release(request.id);
        });
      }
      for (const port of current) {
        if (!partition.has(port)) {
          current.delete(port);
          port.release(request.id);
        }
      }
      for (const [port, sessions] of partition) {
        current.add(port);
        port.scope(request.id, { directory: value.directory, sessions });
      }
      return null;
    },
  });
}
