// SPDX-License-Identifier: LGPL-3.0-only
import {
  STORAGE_RECONCILIATION_BATCH,
  type StorageProbe,
  storageProbeKey,
  type StorageReconcileState,
} from "@otk/protocol";
import type { ClientSidecars } from "./sidecars.ts";

type Disposition = "drop" | "server" | "restore" | "recover" | "park";

/** An absent or uncertain forwarded write must never become a new write. */
export function reconcilePersistedRecord(
  record: { forwarded: boolean; userInput: boolean },
  state: StorageReconcileState["state"],
): Disposition {
  switch (state) {
    case "current":
      return "server";
    case "settled":
      return "drop";
    case "orphan":
    case "refused":
      return record.userInput ? "recover" : "drop";
    case "absent":
    case "unknown":
      return !record.forwarded
        ? "restore"
        : record.userInput
        ? "recover"
        : "drop";
    case "unavailable":
    case "unconfirmed":
      return "park";
  }
}

export type StorageLookup = (probe: StorageProbe) => StorageReconcileState;

export interface PersistedOwner {
  records(): Iterable<{ sidecar: string; probe: StorageProbe }>;
  reconcile(state: StorageLookup, sidecar: string): void;
}

type ReadState = (
  sidecar: string,
  probes: StorageProbe[],
  signal: AbortSignal,
) => Promise<readonly StorageReconcileState[]>;

const unavailable = { state: "unavailable" } as const;

export interface StorageReconciliation {
  register(name: string, owner: PersistedOwner): () => void;
  reconcile(sidecar: string, connected?: boolean): Promise<void>;
  reconcileRemoved(known: (sidecar: string) => boolean): void;
}

interface ConnectedStorageReconciliation extends StorageReconciliation {
  welcome(sidecar: string): Promise<void>;
}

export function connectStorageReconciliation(
  sidecars: Pick<ClientSidecars, "connection">,
): ConnectedStorageReconciliation {
  const owner = createStorageReconciliation((sidecar, probes, signal) =>
    sidecars.connection(sidecar).rpc.call("storage.reconcile", { probes }, {
      signal,
      presentation: "feature-owned",
    })
  );
  const requestOwners = new Map<string, () => void>();
  const scheduled = new Set<string>();
  return {
    ...owner,
    welcome(sidecar) {
      requestOwners.get(sidecar)?.();
      const connection = sidecars.connection(sidecar);
      function changed() {
        if (scheduled.has(sidecar)) return;
        scheduled.add(sidecar);
        queueMicrotask(() => {
          scheduled.delete(sidecar);
          if (connection.connected) void owner.reconcile(sidecar);
        });
      }
      requestOwners.set(
        sidecar,
        owner.register(
          `requests:${sidecar}`,
          connection.requests.storageOwner(sidecar, changed),
        ),
      );
      return owner.reconcile(sidecar);
    },
  };
}

/** One batch pass before activating stored effects. A superseded pass can't publish. */
export function createStorageReconciliation(
  read: ReadState,
): StorageReconciliation {
  const owners = new Map<string, PersistedOwner>();
  const passes = new Map<string, AbortController>();

  function register(name: string, owner: PersistedOwner) {
    if (owners.has(name)) throw new Error(`Duplicate storage owner: ${name}`);
    owners.set(name, owner);
    return function unregister() {
      if (owners.get(name) === owner) owners.delete(name);
    };
  }

  async function reconcile(sidecar: string, connected = true) {
    passes.get(sidecar)?.abort();
    const pass = new AbortController();
    passes.set(sidecar, pass);
    const participating = new Map<string, PersistedOwner>();
    const probes = new Map<string, StorageProbe>();
    for (const [name, owner] of owners) {
      for (const record of owner.records()) {
        if (record.sidecar !== sidecar) continue;
        probes.set(storageProbeKey(record.probe), record.probe);
        participating.set(name, owner);
      }
    }
    const evidence = new Map<string, StorageReconcileState>();
    try {
      const entries = [...probes];
      if (connected) {
        for (
          let i = 0;
          i < entries.length && !pass.signal.aborted;
          i += STORAGE_RECONCILIATION_BATCH
        ) {
          const batch = entries.slice(i, i + STORAGE_RECONCILIATION_BATCH);
          const result = await read(
            sidecar,
            batch.map(([, probe]) => probe),
            pass.signal,
          );
          if (result.length !== batch.length) break;
          for (let j = 0; j < batch.length; j++) {
            evidence.set(batch[j][0], result[j]);
          }
        }
      }
    } catch {
      // No answer is not negative evidence. Preserve that owner's data.
    } finally {
      if (passes.get(sidecar) === pass) passes.delete(sidecar);
    }
    if (pass.signal.aborted) return;
    function state(probe: StorageProbe) {
      return evidence.get(storageProbeKey(probe)) ?? unavailable;
    }
    for (const [name, owner] of participating) {
      if (owners.get(name) === owner) owner.reconcile(state, sidecar);
    }
  }

  return { register, reconcile, reconcileRemoved };

  function reconcileRemoved(known: (sidecar: string) => boolean) {
    for (const owner of owners.values()) {
      const removed = new Set<string>();
      for (const { sidecar } of owner.records()) {
        if (!known(sidecar)) removed.add(sidecar);
      }
      for (const sidecar of removed) {
        owner.reconcile(() => ({ state: "orphan" }), sidecar);
      }
    }
  }
}
