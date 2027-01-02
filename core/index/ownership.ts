// SPDX-License-Identifier: LGPL-3.0-only
import type { DiagnosticSink, ExecutionOwner } from "@otk/protocol";
import { OperationFailure } from "@otk/protocol";
import type { SessionMetadata } from "@otk/protocol";
import type { SessionOwners, StoreWrite } from "@otk/store";
import { ExecutionFailure } from "../requests/failures.ts";

export type OwnershipTransferListener = (
  ids: readonly string[],
  fromInstance: string,
  toInstance: string,
) => void;

export type LateSourceActivityListener = (
  fromInstance: string,
  sessionID: string,
) => void;

export type ForeignPublicationListener = (
  fromInstance: string,
  ownerInstance: string,
  sessionID: string,
) => void;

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

export interface ClaimOptions {
  readonly inventory?: boolean;
  readonly status?: SessionMetadata["status"];
}

export function shouldNotifyLateSourceActivity(
  options?: ClaimOptions,
): boolean {
  return !(
    options?.inventory === true &&
    (options.status === undefined || options.status === "idle")
  );
}

export interface SessionAdmission extends InstancePublication {
  owns(id: string): boolean;
  /** Test an address without taking ownership of an unobserved ID. */
  allows(id: string, options?: ClaimOptions): boolean;
  claim(id: string, parentID?: string, options?: ClaimOptions): boolean;
  claimPacket?(
    rows: readonly SessionMetadata[],
    prepare: (
      rows: readonly SessionMetadata[],
    ) => ((tx: StoreWrite) => void) | undefined,
  ): readonly SessionMetadata[];
  placement?(id: string): ExecutionOwner | undefined;
  recordPlacement?(id: string, owner: ExecutionOwner): void;
}

export function assertPublicationActive(
  admission: InstancePublication,
  sessionID?: string,
): void {
  if (!admission.active()) {
    throw new OperationFailure(
      "rejected",
      "instance.unavailable",
      new Error(
        sessionID
          ? `Publication for instance ${admission.instanceID} retired while admitting ${sessionID}`
          : `Publication for instance ${admission.instanceID} retired`,
      ),
      { reason: "The harness connection changed. Retry when ready." },
    );
  }
}

export function assertSessionOwned(
  admission: SessionAdmission,
  id: string,
): void {
  assertPublicationActive(admission, id);
  if (!admission.owns(id)) {
    assertPublicationActive(admission, id);
    foreignSession();
  }
}

export function assertSessionAllowed(
  admission: SessionAdmission,
  id: string,
  options?: ClaimOptions,
): void {
  assertPublicationActive(admission, id);
  if (!admission.allows(id, options)) {
    assertPublicationActive(admission, id);
    foreignSession();
  }
}

export function assertSessionClaimed(
  admission: SessionAdmission,
  id: string,
  parentID?: string,
  options?: ClaimOptions,
): void {
  assertPublicationActive(admission, id);
  if (!admission.claim(id, parentID, options)) {
    assertPublicationActive(admission, id);
    foreignSession();
  }
}

/** Shared admission authority; SQLite owns cold and nonresident identities. */
export class OwnershipMap {
  #known = new Map<string, string>();
  #placement = new Map<string, ExecutionOwner>();
  #placed = new Set<(id: string) => void>();
  #admitted = new Set<(id: string) => void>();
  #transferred = new Set<OwnershipTransferListener>();
  #lateSourceActivity = new Set<LateSourceActivityListener>();
  #foreignPublication = new Set<ForeignPublicationListener>();
  #quietTransferred = new Map<string, Set<string>>();
  #quietPendingImport = new Map<string, Set<string>>();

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

  observeTransfer(listener: OwnershipTransferListener): () => void {
    this.#transferred.add(listener);
    return () => this.#transferred.delete(listener);
  }

  observeLateSourceActivity(listener: LateSourceActivityListener): () => void {
    this.#lateSourceActivity.add(listener);
    return () => this.#lateSourceActivity.delete(listener);
  }

  observeForeignPublication(listener: ForeignPublicationListener): () => void {
    this.#foreignPublication.add(listener);
    return () => this.#foreignPublication.delete(listener);
  }

  /** Seed or record sessions explicitly transferred off `fromInstance` so
   * late source events drop silently instead of spamming conflict warnings. */
  markQuietTransferred(fromInstance: string, ids: readonly string[]): void {
    if (!fromInstance || !ids.length) return;
    let set = this.#quietTransferred.get(fromInstance);
    if (!set) this.#quietTransferred.set(fromInstance, set = new Set());
    for (const id of ids) {
      if (id) set.add(id);
    }
  }

  isQuietTransferred(instanceID: string, id: string): boolean {
    return this.#quietTransferred.get(instanceID)?.has(id) ?? false;
  }

  /** Record target-side `'imported'` sessions before ownership commits so
   * early target publications drop quietly without stealing ownership. */
  markQuietPendingImport(targetInstance: string, ids: readonly string[]): void {
    if (!targetInstance || !ids.length) return;
    let set = this.#quietPendingImport.get(targetInstance);
    if (!set) this.#quietPendingImport.set(targetInstance, set = new Set());
    for (const id of ids) {
      if (id) set.add(id);
    }
  }

  clearQuietPendingImport(
    targetInstance: string,
    ids: readonly string[],
  ): void {
    const set = this.#quietPendingImport.get(targetInstance);
    if (!set) return;
    for (const id of ids) set.delete(id);
    if (!set.size) this.#quietPendingImport.delete(targetInstance);
  }

  isQuietPendingImport(instanceID: string, id: string): boolean {
    return this.#quietPendingImport.get(instanceID)?.has(id) ?? false;
  }

  /** Atomically transfer durable ownership (plus optional caller writes) in one
   * SQLite transaction, then update caches, quiet sets, and transfer observers. */
  transfer(
    ids: readonly string[],
    fromInstance: string,
    toInstance: string,
    onWrite?: (tx: StoreWrite) => void,
  ): string[] {
    if (!fromInstance || !toInstance) {
      throw new TypeError("Transfer instances must be non-empty");
    }
    if (fromInstance === toInstance) {
      throw new TypeError("Transfer source and target instances must differ");
    }
    const unique = [...new Set(ids)].filter(Boolean);
    if (!unique.length) return [];
    this.store.db.write((tx) => {
      this.store.transfer(unique, fromInstance, toInstance, tx);
      onWrite?.(tx);
    });
    const quietTarget = this.#quietTransferred.get(toInstance);
    for (const id of unique) {
      this.#known.set(id, toInstance);
      quietTarget?.delete(id);
    }
    if (quietTarget && !quietTarget.size) {
      this.#quietTransferred.delete(toInstance);
    }
    this.clearQuietPendingImport(toInstance, unique);
    this.markQuietTransferred(fromInstance, unique);
    for (const listener of this.#transferred) {
      listener(unique, fromInstance, toInstance);
    }
    return unique;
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
    rejected: (
      id: string,
      owner: string,
      notifyLateActivity?: boolean,
    ) => false,
  ): readonly SessionMetadata[] {
    const missing = new Set<string>();
    const candidates = rows.filter(({ id, parentID, status }) => {
      const witness = this.#witness(id, parentID);
      const owners = witness.map((key) => this.get(key));
      const conflict = owners.findIndex((owner) => owner && owner !== instance);
      if (conflict !== -1) {
        return rejected(
          witness[conflict],
          owners[conflict]!,
          shouldNotifyLateSourceActivity({ inventory: true, status }),
        );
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
      const accepted = candidates.filter(({ id, parentID, status }) => {
        const absent = this.#witness(id, parentID).filter((key) =>
          missing.has(key) && !claimed.has(key)
        );
        if (!absent.length) return true;
        const conflict = this.store.claim(instance, absent, at, tx);
        if (conflict) {
          return rejected(
            conflict.id,
            conflict.owner,
            shouldNotifyLateSourceActivity({ inventory: true, status }),
          );
        }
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
    const rejected = (
      id: string,
      owner: string,
      notifyLateActivity = true,
    ): false => {
      if (this.isQuietTransferred(instanceID, id)) {
        if (notifyLateActivity) {
          for (const listener of this.#lateSourceActivity) {
            listener(instanceID, id);
          }
        }
        return false;
      }
      if (this.isQuietPendingImport(instanceID, id)) {
        return false;
      }
      for (const listener of this.#foreignPublication) {
        listener(instanceID, owner, id);
      }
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
      allows: (id, options) => {
        if (!source.active()) return false;
        const owner = this.get(id);
        return owner === undefined || owner === instanceID ||
          rejected(
            id,
            owner,
            options === undefined
              ? false
              : shouldNotifyLateSourceActivity(options),
          );
      },
      claim: (id, parentID, options) => {
        if (!source.active()) return false;
        const notifyLateActivity = shouldNotifyLateSourceActivity(options);
        const ids = this.#witness(id, parentID);
        const missing: string[] = [];
        for (const key of ids) {
          const owner = this.get(key);
          if (owner === undefined) missing.push(key);
          else if (owner !== instanceID) {
            return rejected(key, owner, notifyLateActivity);
          }
        }
        if (missing.length) {
          const conflict = this.store.claim(instanceID, missing, Date.now());
          if (conflict) {
            this.#known.set(conflict.id, conflict.owner);
            return rejected(conflict.id, conflict.owner, notifyLateActivity);
          }
          this.#publishClaims(missing, instanceID);
        }
        return true;
      },
    };
  }
}
