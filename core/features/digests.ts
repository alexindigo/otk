// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import { type DigestsCapability, isSessionID } from "@otk/protocol";
import { text } from "../ws/params.ts";
import type { RpcRegistry, SessionTarget } from "../ws/registry.ts";
import type { OwnershipMap } from "../index/ownership.ts";
import { projectPath } from "./project-scan.ts";

interface ActiveDigestLease {
  directory?: string;
  sessions: readonly string[];
  ports: Set<DigestsCapability>;
}

/** Partition visible sessions across active digest ports by current owner. */
export function partitionDigestScope(
  targets: readonly SessionTarget[],
  ownership: Pick<OwnershipMap, "get"> | undefined,
  sessions: readonly string[],
): Map<DigestsCapability, string[]> {
  const partition = new Map<DigestsCapability, string[]>();
  if (targets.length === 1) {
    const port = targets[0].harness.capabilities.digests;
    if (port) partition.set(port, [...sessions]);
    return partition;
  }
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
  for (const id of sessions) {
    const owner = ownership?.get(id);
    const port = owner === undefined ? undefined : ports.get(owner);
    if (!port) continue;
    let owned = partition.get(port);
    if (!owned) partition.set(port, owned = []);
    owned.push(id);
  }
  return partition;
}

function applyDigestLease(
  leaseID: string,
  lease: ActiveDigestLease,
  targets: readonly SessionTarget[],
  ownership: Pick<OwnershipMap, "get"> | undefined,
): void {
  const partition = partitionDigestScope(targets, ownership, lease.sessions);
  for (const port of lease.ports) {
    if (!partition.has(port)) {
      lease.ports.delete(port);
      port.release(leaseID);
    }
  }
  for (const [port, sessions] of partition) {
    lease.ports.add(port);
    port.scope(leaseID, { directory: lease.directory, sessions });
  }
}

export function registerDigests(
  rpc: RpcRegistry,
  _harness?: Harness,
): () => void {
  const scopes = new Map<string, ActiveDigestLease>();
  let observedOwnership: OwnershipMap | undefined;
  let stopTransfer: (() => void) | undefined;
  const repartition = (ids: readonly string[]) => {
    if (!ids.length || !scopes.size) return;
    const moved = new Set(ids);
    const targets = rpc.context.instanceTargets();
    const ownership = rpc.context.sessionReads.ownership;
    for (const [leaseID, lease] of scopes) {
      if (!lease.sessions.some((id) => moved.has(id))) continue;
      applyDigestLease(leaseID, lease, targets, ownership);
    }
  };
  const observeOwnership = (ownership: OwnershipMap | undefined) => {
    if (!ownership || ownership === observedOwnership) return;
    stopTransfer?.();
    observedOwnership = ownership;
    stopTransfer = ownership.observeTransfer((ids) => repartition(ids));
  };
  observeOwnership(rpc.context.sessionReads.ownership);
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
    handler(ctx, value) {
      const request = ctx.request;
      if (!request || request.signal.aborted) {
        throw new HarnessError(
          "request",
          "Visible scope requires a live connection lifetime",
        );
      }
      observeOwnership(ctx.sessionReads.ownership);
      let lease = scopes.get(request.id);
      if (!lease) {
        lease = {
          directory: value.directory,
          sessions: [...value.sessions],
          ports: new Set(),
        };
        scopes.set(request.id, lease);
        request.defer(() => {
          scopes.delete(request.id);
          for (const port of lease!.ports) port.release(request.id);
          lease!.ports.clear();
        });
      } else {
        lease.directory = value.directory;
        lease.sessions = [...value.sessions];
      }
      applyDigestLease(
        request.id,
        lease,
        ctx.instanceTargets(),
        ctx.sessionReads.ownership,
      );
      return null;
    },
  });
  return () => {
    stopTransfer?.();
    stopTransfer = undefined;
    observedOwnership = undefined;
  };
}
