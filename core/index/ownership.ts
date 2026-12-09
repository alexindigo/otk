// SPDX-License-Identifier: LGPL-3.0-only
import type { DiagnosticSink, ExecutionOwner } from "@otk/protocol";
import type { SessionMetadata } from "@otk/protocol";
import type { SessionOwners, StoreWrite } from "@otk/store";
import { ExecutionFailure } from "../requests/failures.ts";

export function foreignSession(): never {
  throw new ExecutionFailure({
    code: "session.owner",
    retry: "none",
    facts: { reason: "That session does not belong to this harness instance." },
  });
}

export interface InstancePublication {
  readonly instanceID: string;
  readonly generation: number;
  active(): boolean;
}

export interface SessionAdmission extends InstancePublication {
  owns(id: string): boolean;
  /** Test an address without taking ownership of an unobserved ID. */
  allows(id: string): boolean;
  claim(id: string, parentID?: string): boolean;
  /** A keyed native proof may wait for first-claim acknowledgement. */
  claimProven?(id: string, parentID?: string): Promise<boolean>;
  claimPacket?(
    rows: readonly SessionMetadata[],
    prepare: (
      rows: readonly SessionMetadata[],
    ) => ((tx: StoreWrite) => void) | undefined,
  ): readonly SessionMetadata[];
  placement?(id: string): ExecutionOwner | undefined;
  recordPlacement?(id: string, owner: ExecutionOwner): void | Promise<void>;
}

export function claimProvenSession(
  admission: SessionAdmission,
  id: string,
  parentID?: string,
): boolean | Promise<boolean> {
  return admission.claimProven?.(id, parentID) ?? admission.claim(id, parentID);
}

type OwnershipReadPort = Pick<SessionOwners, "get" | "placement">;
export type OwnershipWritePort = {
  claim(
    input: { instance: string; ids: readonly string[]; firstSeen: number },
  ): Promise<{
    claimed: string[];
    conflict?: { id: string; owner: string };
  }>;
  recordPlacement?(
    input: { sessionID: string; instance: string; placement: ExecutionOwner },
  ): Promise<ExecutionOwner | undefined>;
};

/** Shared admission authority; SQLite owns cold and nonresident identities. */
export class OwnershipMap {
  #known = new Map<string, string>();
  #placement = new Map<string, ExecutionOwner>();
  #placed = new Set<(id: string) => void>();
  #admitted = new Set<(id: string) => void>();

  constructor(
    readonly store: OwnershipReadPort | SessionOwners,
    readonly diagnostic: DiagnosticSink,
    readonly writes?: OwnershipWritePort,
  ) {}

  #direct(): SessionOwners {
    if (!("db" in this.store) || this.writes) {
      throw new Error("Keyed ownership changes require writer acknowledgement");
    }
    return this.store;
  }

  get(id: string): string | undefined {
    const owner = this.#known.get(id) ?? this.store.get(id);
    if (owner !== undefined) this.#known.set(id, owner);
    return owner;
  }

  observeAdmission(listener: (id: string) => void): () => void {
    this.#admitted.add(listener);
    return () => this.#admitted.delete(listener);
  }

  placement(id: string): ExecutionOwner | undefined {
    const value = this.#placement.get(id) ?? this.store.placement(id);
    if (value) this.#placement.set(id, value);
    return value;
  }

  observePlacement(listener: (id: string) => void): () => void {
    this.#placed.add(listener);
    return () => this.#placed.delete(listener);
  }

  #witness(id: string, parentID?: string): readonly string[] {
    return parentID && parentID !== id ? [id, parentID] : [id];
  }

  #publishClaims(ids: Iterable<string>, instance: string): void {
    for (const id of ids) this.#known.set(id, instance);
    for (const id of ids) for (const listener of this.#admitted) listener(id);
  }

  /** The history transaction claimed these rows before reporting them. */
  installAcknowledgedClaims(ids: readonly string[], instance: string): void {
    if (!this.writes) {
      throw new Error("Direct ownership publishes in its transaction");
    }
    this.#publishClaims(ids, instance);
  }

  #claimPacket(
    instance: string,
    rows: readonly SessionMetadata[],
    prepare: (
      rows: readonly SessionMetadata[],
    ) => ((tx: StoreWrite) => void) | undefined,
    rejected: (id: string, owner: string) => false,
  ): readonly SessionMetadata[] {
    const store = this.#direct();
    const missing = new Set<string>();
    const candidates = rows.filter(({ id, parentID }) => {
      const witness = this.#witness(id, parentID);
      const owners = witness.map((key) => this.get(key));
      const conflict = owners.findIndex((owner) => owner && owner !== instance);
      if (conflict !== -1) {
        return rejected(witness[conflict], owners[conflict]!);
      }
      witness.forEach((key, i) => {
        if (!owners[i]) missing.add(key);
      });
      return true;
    });
    if (!missing.size) {
      const write = prepare(candidates);
      if (write) store.db.write(write);
      return candidates;
    }
    const claimed = new Set<string>();
    const at = Date.now();
    const committed = store.db.write((tx) => {
      const accepted = candidates.filter(({ id, parentID }) => {
        const absent = this.#witness(id, parentID).filter((key) =>
          missing.has(key) && !claimed.has(key)
        );
        if (!absent.length) return true;
        const conflict = store.claim(instance, absent, at, tx);
        if (conflict) return rejected(conflict.id, conflict.owner);
        for (const key of absent) claimed.add(key);
        return true;
      });
      prepare(accepted)?.(tx);
      return accepted;
    });
    this.#publishClaims(claimed, instance);
    return committed;
  }

  async #claimProven(
    source: InstancePublication,
    id: string,
    parentID: string | undefined,
    rejected: (id: string, owner: string) => false,
  ): Promise<boolean> {
    if (!source.active()) return false;
    const ids = this.#witness(id, parentID);
    let missing = false;
    for (const key of ids) {
      const owner = this.get(key);
      if (owner === undefined) missing = true;
      else if (owner !== source.instanceID) return rejected(key, owner);
    }
    if (!missing) return true;
    const { claimed, conflict } = await this.writes!.claim({
      instance: source.instanceID,
      ids,
      firstSeen: Date.now(),
    });
    if (!source.active()) return false;
    if (conflict) return rejected(conflict.id, conflict.owner);
    this.#publishClaims(claimed, source.instanceID);
    return true;
  }

  #installPlacement(id: string, value: ExecutionOwner): void {
    if (this.#placement.has(id)) return;
    this.#placement.set(id, value);
    for (const listener of this.#placed) listener(id);
  }

  async #recordAcknowledgedPlacement(
    source: InstancePublication,
    id: string,
    owner: ExecutionOwner,
  ): Promise<void> {
    const record = this.writes?.recordPlacement;
    if (!record) throw new Error("Placement requires a durable write port");
    const value = await record({
      sessionID: id,
      instance: source.instanceID,
      placement: owner,
    });
    if (value && source.active()) this.#installPlacement(id, value);
  }

  scope(source: InstancePublication): SessionAdmission {
    const { instanceID } = source;
    const rejected = (id: string, owner: string): false => {
      this.diagnostic(
        "warn",
        `Session ${id} belongs to ${owner}; rejected publication from ${instanceID}`,
      );
      return false;
    };
    return {
      ...source,
      ...(this.writes
        ? {
          claimProven: (id: string, parentID?: string) =>
            this.#claimProven(source, id, parentID, rejected),
        }
        : {
          claimPacket: (
            rows: readonly SessionMetadata[],
            prepare: Parameters<
              NonNullable<SessionAdmission["claimPacket"]>
            >[1],
          ) =>
            source.active()
              ? this.#claimPacket(instanceID, rows, prepare, rejected)
              : [],
        }),
      placement: (id) => this.placement(id),
      recordPlacement: (id, owner) => {
        if (
          !source.active() || this.get(id) !== instanceID || this.placement(id)
        ) return;
        if (this.writes) {
          return this.#recordAcknowledgedPlacement(source, id, owner);
        }
        this.#direct().recordPlacement(id, instanceID, owner);
        this.#installPlacement(id, owner);
      },
      owns: (id) => source.active() && this.get(id) === instanceID,
      allows: (id) => {
        if (!source.active()) return false;
        const owner = this.get(id);
        return owner === undefined || owner === instanceID ||
          rejected(id, owner);
      },
      claim: (id, parentID) => {
        if (!source.active()) return false;
        const ids = this.#witness(id, parentID);
        const missing: string[] = [];
        for (const key of ids) {
          const owner = this.get(key);
          if (owner === undefined) missing.push(key);
          else if (owner !== instanceID) return rejected(key, owner);
        }
        if (missing.length) {
          const conflict = this.#direct().claim(
            instanceID,
            missing,
            Date.now(),
          );
          if (conflict) {
            this.#known.set(conflict.id, conflict.owner);
            return rejected(conflict.id, conflict.owner);
          }
          this.#publishClaims(missing, instanceID);
        }
        return true;
      },
    };
  }
}
