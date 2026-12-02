// SPDX-License-Identifier: LGPL-3.0-only
import type { DiagnosticSink, ExecutionOwner } from "@otk/protocol";
import type { SessionOwners } from "@otk/store";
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
        const ids = parentID && parentID !== id ? [id, parentID] : [id];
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
          for (const key of missing) this.#known.set(key, instanceID);
          for (const key of missing) {
            for (const listener of this.#admitted) listener(key);
          }
        }
        return true;
      },
    };
  }
}
