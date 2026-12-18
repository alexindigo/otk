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
  claimPacket?(
    rows: readonly SessionMetadata[],
    prepare: (
      rows: readonly SessionMetadata[],
    ) => ((tx: StoreWrite) => void) | undefined,
  ): readonly SessionMetadata[];
  placement?(id: string): ExecutionOwner | undefined;
  recordPlacement?(id: string, owner: ExecutionOwner): void;
}

/** Shared admission authority; SQLite owns cold and nonresident identities. */
export class OwnershipMap {
  #known = new Map<string, string>();
  #placement = new Map<string, ExecutionOwner>();
  #placed = new Set<(id: string) => void>();
  #admitted = new Set<(id: string) => void>();

  constructor(
    readonly store: SessionOwners,
    readonly diagnostic: DiagnosticSink,
  ) {}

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

  #claimPacket(
    instance: string,
    rows: readonly SessionMetadata[],
    prepare: (
      rows: readonly SessionMetadata[],
    ) => ((tx: StoreWrite) => void) | undefined,
    rejected: (id: string, owner: string) => false,
  ): readonly SessionMetadata[] {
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
      if (write) this.store.db.write(write);
      return candidates;
    }
    const claimed = new Set<string>();
    const at = Date.now();
    const committed = this.store.db.write((tx) => {
      const accepted = candidates.filter(({ id, parentID }) => {
        const absent = this.#witness(id, parentID).filter((key) =>
          missing.has(key) && !claimed.has(key)
        );
        if (!absent.length) return true;
        const conflict = this.store.claim(instance, absent, at, tx);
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
      claimPacket: (rows, prepare) =>
        source.active()
          ? this.#claimPacket(instanceID, rows, prepare, rejected)
          : [],
      placement: (id) => this.placement(id),
      recordPlacement: (id, owner) => {
        if (
          !source.active() || this.get(id) !== instanceID || this.placement(id)
        ) return;
        this.store.recordPlacement(id, instanceID, owner);
        this.#placement.set(id, owner);
        for (const listener of this.#placed) listener(id);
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
          const conflict = this.store.claim(instanceID, missing, Date.now());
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
