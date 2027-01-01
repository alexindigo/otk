// SPDX-License-Identifier: LGPL-3.0-only
export type { PluginStorage } from "./plugin-storage.ts";
import {
  type DigestIndexDelta,
  type IndexEntry,
  type IndexMetadata,
  sessionAncestors,
  type SessionMetadata,
} from "@otk/protocol";
import type { DigestSequence } from "./digest.ts";
import { assertServingTurn } from "./serving-turn.ts";

export type TurnResidency = "unleased" | "loading" | "resident";

export interface TurnResidencyState {
  state: TurnResidency;
  snapshotRevision?: number;
  snapshotPart?: number;
  stagedTurns?: DigestIndexDelta["turns"]["upsert"];
}

export interface TurnResidencyTransition {
  residency: TurnResidencyState;
  turns: DigestIndexDelta["turns"]["upsert"];
  removedStale: string[];
}

/** Advance turn-map residency and stage complete snapshot replays atomically. */
export function applyTurnResidencyDelta(
  current: TurnResidencyState,
  existingTurns: Readonly<DigestIndexDelta["turns"]["upsert"]>,
  revision: number,
  deltaTurns: DigestIndexDelta["turns"],
  sequence?: DigestSequence,
): TurnResidencyTransition {
  if (current.state === "unleased") {
    return {
      residency: current,
      turns: existingTurns as DigestIndexDelta["turns"]["upsert"],
      removedStale: [],
    };
  }
  const hasUpsert = Object.keys(deltaTurns.upsert).length > 0;
  const hasRemove = deltaTurns.remove.length > 0;
  const mergeExisting = () => {
    if (!hasUpsert && !hasRemove) {
      return existingTurns as DigestIndexDelta["turns"]["upsert"];
    }
    const merged: DigestIndexDelta["turns"]["upsert"] = {
      ...existingTurns,
      ...structuredClone(deltaTurns.upsert),
    };
    for (const id of deltaTurns.remove) delete merged[id];
    return merged;
  };
  if (!sequence?.snapshot) {
    const residency: TurnResidencyState =
      current.snapshotRevision !== undefined &&
        revision > current.snapshotRevision
        ? { state: current.state }
        : current;
    return { residency, turns: mergeExisting(), removedStale: [] };
  }
  if (sequence.part === 0) {
    const staged: DigestIndexDelta["turns"]["upsert"] = structuredClone(
      deltaTurns.upsert,
    );
    for (const id of deltaTurns.remove) delete staged[id];
    if (sequence.last) {
      const removedStale = Object.keys(existingTurns).filter(
        (id) => !(id in staged),
      );
      return {
        residency: { state: "resident" },
        turns: staged,
        removedStale,
      };
    }
    return {
      residency: {
        state: current.state,
        snapshotRevision: revision,
        snapshotPart: 0,
        stagedTurns: staged,
      },
      turns: mergeExisting(),
      removedStale: [],
    };
  }
  if (
    current.snapshotRevision === revision &&
    current.snapshotPart === sequence.part - 1
  ) {
    const staged: DigestIndexDelta["turns"]["upsert"] = {
      ...(current.stagedTurns ?? {}),
      ...structuredClone(deltaTurns.upsert),
    };
    for (const id of deltaTurns.remove) delete staged[id];
    if (sequence.last) {
      const removedStale = Object.keys(existingTurns).filter(
        (id) => !(id in staged),
      );
      return {
        residency: { state: "resident" },
        turns: staged,
        removedStale,
      };
    }
    return {
      residency: {
        state: current.state,
        snapshotRevision: revision,
        snapshotPart: sequence.part,
        stagedTurns: staged,
      },
      turns: mergeExisting(),
      removedStale: [],
    };
  }
  return {
    residency: current,
    turns: existingTurns as DigestIndexDelta["turns"]["upsert"],
    removedStale: [],
  };
}

type CatalogMerge = (
  entry: SessionMetadata,
  current: IndexMetadata | undefined,
) => SessionMetadata;

/** Freeze newly owned branches once; unchanged digest/turn branches are shared. */
function immutable<T extends object>(value: T): T {
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      if (child !== null && typeof child === "object") immutable(child);
    }
  }
  return value;
}

/** The adapter's index port excludes aggregate turn-loader, lease and transfer ownership. */
export type SessionIndexView = Omit<
  SessionIndex,
  | "turnLoader"
  | "retainTurns"
  | "transferOwner"
  | "turnResidency"
  | "activeTurnLeases"
  | "incompleteTurnLeases"
  | "reloadTurnLease"
>;

/** Authoritative metadata storage; the application may lend a scoped view. */
export class SessionIndex {
  publicationPacket(apply: () => void): void {
    apply();
  }
  /** A bounded startup packet may share one durable admission in core. */
  startupPacket(apply: () => void): void {
    assertServingTurn();
    this.publicationPacket(apply);
  }
  #topologyListeners = new Set<(id: string, parentID?: string) => void>();
  observeTopology(
    listener: (id: string, parentID?: string) => void,
  ): () => void {
    this.#topologyListeners.add(listener);
    return () => {
      this.#topologyListeners.delete(listener);
    };
  }
  #topology(id: string, parentID?: string): void {
    for (const listener of this.#topologyListeners) listener(id, parentID);
  }
  #digestListeners = new Set<(id: string) => void>();
  observeDigest(listener: (id: string) => void): () => void {
    this.#digestListeners.add(listener);
    return () => {
      this.#digestListeners.delete(listener);
    };
  }
  helper(id: string): import("@otk/protocol").HelperSummary | undefined {
    const entry = this.#entries.get(id);
    return entry?.deleted
      ? {
        state: "unavailable",
        revision: entry.digest.revision,
        progress: { state: "unavailable" },
      }
      : entry?.digest.helper && structuredClone(entry.digest.helper);
  }
  #entries = new Map<string, IndexEntry>();
  #children = new Map<string, Set<string>>();
  #turnLeases = new Map<
    string,
    {
      count: number;
      controller: AbortController;
      residency: TurnResidencyState;
    }
  >();
  /** Set by an owner that keeps turn detail durably (the digest store). Then
   * unleased turn detail is not resident here: a lease loads it from the owner. */
  turnLoader?: (id: string, signal: AbortSignal) => void;
  #invalidateTurnLease(id: string): void {
    const lease = this.#turnLeases.get(id);
    if (!lease) return;
    lease.controller.abort(
      new DOMException("Turn lease invalidated", "AbortError"),
    );
    lease.controller = new AbortController();
    lease.residency = { state: "loading" };
  }
  turnResidency(id: string): TurnResidency {
    if (!this.turnLoader) return "resident";
    const lease = this.#turnLeases.get(id);
    if (!lease) return "unleased";
    if (!this.#entries.has(id)) return "loading";
    return lease.residency.state;
  }
  activeTurnLeases(): string[] {
    return !this.turnLoader ? [] : [...this.#turnLeases.keys()];
  }
  incompleteTurnLeases(): string[] {
    if (!this.turnLoader) return [];
    const pending: string[] = [];
    for (const [id, lease] of this.#turnLeases) {
      if (!this.#entries.has(id) || lease.residency.state !== "resident") {
        pending.push(id);
      }
    }
    return pending;
  }
  reloadTurnLease(id: string): boolean {
    if (!this.turnLoader) return false;
    const lease = this.#turnLeases.get(id);
    if (!lease) return false;
    lease.controller.abort(
      new DOMException("Turn lease reloaded", "AbortError"),
    );
    lease.controller = new AbortController();
    lease.residency = { state: "loading" };
    this.turnLoader(id, lease.controller.signal);
    return true;
  }
  /** Lease turn detail for one identity; released detail leaves the index. */
  retainTurns(id: string): () => void {
    const existing = this.#turnLeases.get(id);
    if (existing) {
      existing.count++;
    } else {
      const lease = {
        count: 1,
        controller: new AbortController(),
        residency: { state: "loading" } as TurnResidencyState,
      };
      this.#turnLeases.set(id, lease);
      this.turnLoader?.(id, lease.controller.signal);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const lease = this.#turnLeases.get(id);
      if (!lease) return;
      if (--lease.count > 0) return;
      this.#turnLeases.delete(id);
      lease.controller.abort(
        new DOMException("Turn lease released", "AbortError"),
      );
      const entry = this.#entries.get(id);
      if (!this.turnLoader || !entry) return;
      if (!Object.keys(entry.digest.turns).length) return;
      this.#entries.set(
        id,
        immutable({ ...entry, digest: { ...entry.digest, turns: {} } }),
      );
    };
  }
  get(id: string): IndexEntry | undefined {
    const entry = this.#entries.get(id);
    return entry && structuredClone(entry);
  }
  /** Detached live metadata; status/topology reads never traverse turn history. */
  getMetadata(id: string): Omit<IndexEntry, "digest"> | undefined {
    const entry = this.#entries.get(id);
    if (!entry) return;
    const { digest: _digest, ...metadata } = entry;
    return structuredClone(metadata);
  }
  *values(): IterableIterator<IndexEntry> {
    for (const entry of this.#entries.values()) yield structuredClone(entry);
  }
  /** Stable, deeply immutable entries for serialization without a history clone. */
  snapshotEntries(): readonly IndexEntry[] {
    return Object.freeze([...this.#entries.values()]);
  }
  /** Same immutable publication contract, for one demanded identity. */
  snapshotEntry(id: string): IndexEntry | undefined {
    return this.#entries.get(id);
  }
  ancestors(id: string): string[] {
    return sessionAncestors(id, (id) => this.#entries.get(id));
  }
  descendants(id: string): Set<string> {
    const ids = new Set([id]);
    for (const current of ids) {
      for (const child of this.#children.get(current) ?? []) ids.add(child);
    }
    return ids;
  }
  #edge(id: string, parent?: string, remove = false): void {
    if (!parent) return;
    if (remove) {
      const children = this.#children.get(parent);
      children?.delete(id);
      if (!children?.size) this.#children.delete(parent);
    } else {
      let children = this.#children.get(parent);
      if (!children) this.#children.set(parent, children = new Set());
      children.add(id);
    }
  }
  reset(entries: SessionMetadata[]): void {
    const previous = new Map(this.#entries);
    this.#entries = new Map(
      entries.map((entry) => [
        entry.id,
        this.#materialize(entry, previous.get(entry.id)),
      ]),
    );
    this.#children.clear();
    for (const entry of this.#entries.values()) {
      this.#edge(entry.id, entry.parentID);
    }
    for (const id of previous.keys()) {
      if (!this.#entries.has(id)) this.#invalidateTurnLease(id);
    }
    this.resetPublished([...this.#entries.values()], previous);
    for (const [id, entry] of this.#entries) {
      if (!previous.has(id) || previous.get(id)?.parentID !== entry.parentID) {
        this.#topology(id, entry.parentID);
      }
    }
    for (const id of previous.keys()) {
      if (!this.#entries.has(id)) this.#topology(id);
    }
  }
  protected resetPublished(
    _entries: IndexEntry[],
    _previous: ReadonlyMap<string, IndexEntry>,
  ): void {}
  protected published(
    _entry: IndexEntry,
    _previous?: IndexEntry,
    _delta?: DigestIndexDelta,
  ): void {}
  /** Native evidence disproved these parent receipts; omission never does. */
  withdrawDeliveries(_ids: readonly string[]): void {}
  protected admitCatalog(_entries: readonly IndexEntry[]): void {}
  protected removed(_id: string): void {}
  #materialize(entry: SessionMetadata, previous?: IndexEntry): IndexEntry {
    const metadata = structuredClone(entry);
    Reflect.deleteProperty(metadata, "digest");
    Reflect.deleteProperty(metadata, "deleted");
    return immutable({
      ...metadata,
      // Sparse activity and cached digest metadata cannot retract a native agent.
      ...(metadata.agent == null && previous?.agent != null
        ? { agent: previous.agent }
        : {}),
      digest: previous?.digest ??
        { state: "digesting", revision: 0, turns: {} },
      ...(previous?.deleted ? { deleted: previous.deleted } : {}),
    });
  }
  /** Catalog reconciliation retains absent identities; absence is not authority. */
  resetMetadata(entries: readonly SessionMetadata[]): void {
    this.upsertCatalog(entries);
  }
  /** Admit a packet before publishing it, without exposing future rows or edges. */
  upsertCatalog(
    entries: readonly SessionMetadata[],
    merge?: CatalogMerge,
  ): void {
    this.publishCatalog(entries, merge);
  }
  protected publishCatalog(
    entries: readonly SessionMetadata[],
    merge?: CatalogMerge,
    admit?: (entry: SessionMetadata) => boolean,
  ): void {
    if (!entries.length) return;
    const prepare = (entry: SessionMetadata, previous?: IndexEntry) => {
      if (!merge) return this.#materialize(entry, previous);
      if (!previous) return this.#materialize(merge(entry, undefined));
      const { digest: _digest, ...current } = previous;
      return this.#materialize(merge(entry, current), previous);
    };
    const staged = new Map<string, IndexEntry>();
    const changes = entries.flatMap((entry) => {
      if (admit && !admit(entry)) return [];
      const previous = staged.get(entry.id) ?? this.#entries.get(entry.id);
      const next = prepare(entry, previous);
      if (next.id !== entry.id || (admit && !admit(next))) return [];
      staged.set(entry.id, next);
      return [{ entry, previous, next }];
    });
    if (!changes.length) return;
    this.admitCatalog(changes.map(({ next }) => next));
    packet: for (const change of changes) {
      const { entry } = change;
      let { previous, next } = change;
      // A synchronous observer can write before the next row. Rebase on that
      // write rather than restoring a stale digest, tombstone or live overlay.
      let current = this.#entries.get(entry.id);
      while (current !== previous) {
        previous = current;
        next = prepare(entry, previous);
        if (next.id !== entry.id || (admit && !admit(next))) continue packet;
        // Only a reentrant change can make additional evidence eligible here.
        this.admitCatalog([next]);
        current = this.#entries.get(entry.id);
      }
      // Row observers are synchronous and may retire the publishing instance.
      if (!admit || admit(next)) this.#publishUpsert(next, previous);
    }
  }
  upsertMetadata(entry: SessionMetadata): void {
    this.upsert(entry);
  }
  upsert(entry: SessionMetadata): void {
    const previous = this.#entries.get(entry.id);
    this.#publishUpsert(this.#materialize(entry, previous), previous);
  }
  #publishUpsert(entry: IndexEntry, previous?: IndexEntry): void {
    this.#edge(entry.id, previous?.parentID, true);
    this.#entries.set(entry.id, entry);
    this.#edge(entry.id, entry.parentID);
    this.published(entry, previous);
    if (!previous || previous.parentID !== entry.parentID) {
      this.#topology(entry.id, entry.parentID);
    }
  }
  applyDigest(delta: DigestIndexDelta, sequence?: DigestSequence): boolean {
    const entry = this.#entries.get(delta.id);
    if (!entry || delta.revision < entry.digest.revision) return false;
    const previous = entry;
    let turns = entry.digest.turns;
    let removedStale: string[] = [];
    if (this.turnLoader) {
      const lease = this.#turnLeases.get(delta.id);
      if (lease) {
        const transition = applyTurnResidencyDelta(
          lease.residency,
          entry.digest.turns,
          delta.revision,
          delta.turns,
          sequence,
        );
        lease.residency = transition.residency;
        turns = transition.turns;
        removedStale = transition.removedStale;
      }
    } else if (
      Object.keys(delta.turns.upsert).length || delta.turns.remove.length
    ) {
      turns = {
        ...entry.digest.turns,
        ...structuredClone(delta.turns.upsert),
      };
      for (const id of delta.turns.remove) delete turns[id];
    }
    const next: IndexEntry = {
      ...entry,
      digest: {
        ...entry.digest,
        ...structuredClone(delta.summary),
        ...(entry.digest.refreshing === undefined &&
            delta.summary.refreshing === undefined
          ? {}
          : {
            refreshing: delta.summary.refreshing ??
              delta.summary.state === "digesting",
          }),
        ...(entry.digest.stale === undefined &&
            delta.summary.stale === undefined
          ? {}
          : { stale: delta.summary.stale ?? false }),
        revision: delta.revision,
        turns,
      },
    };
    if (delta.summary.error === undefined) delete next.digest.error;
    if (delta.helper === null) delete next.digest.helper;
    else if (delta.helper) next.digest.helper = structuredClone(delta.helper);
    if (delta.deleted) next.deleted = structuredClone(delta.deleted);
    else delete next.deleted;
    const publishedDelta = removedStale.length
      ? {
        ...delta,
        turns: {
          ...delta.turns,
          remove: [...new Set([...delta.turns.remove, ...removedStale])],
        },
      }
      : delta;
    this.#entries.set(delta.id, immutable(next));
    this.published(
      this.#entries.get(delta.id)!,
      previous,
      immutable(structuredClone(publishedDelta)),
    );
    for (const listener of this.#digestListeners) listener(delta.id);
    return true;
  }
  /** Swap session ownership in place without eviction, resetting digest
   * revision to 0 so the new owner's digest producer can publish from 0+. */
  transferOwner(
    ids: readonly string[],
    fromInstance: string,
    toInstance: string,
  ): string[] {
    if (!fromInstance || !toInstance || fromInstance === toInstance) return [];
    const transferred: string[] = [];
    for (const id of new Set(ids)) {
      const previous = this.#entries.get(id);
      if (!previous) continue;
      if (previous.owner !== undefined && previous.owner !== fromInstance) {
        continue;
      }
      const next = immutable({
        ...previous,
        owner: toInstance,
        digest: {
          ...previous.digest,
          revision: 0,
          turns: {},
          ...(previous.digest.helper
            ? {
              helper: {
                ...previous.digest.helper,
                revision: 0,
              },
            }
            : {}),
        },
      });
      this.#entries.set(id, next);
      this.published(next, previous);
      if (this.#turnLeases.has(id)) this.reloadTurnLease(id);
      transferred.push(id);
    }
    return transferred;
  }
  remove(id: string): void {
    this.deleteEntry(id);
    this.removed(id);
    this.#topology(id);
  }
  /** A scoped eviction carries no claim about native deletion. */
  protected evictEntry(id: string): void {
    this.deleteEntry(id);
    this.#topology(id);
  }
  private deleteEntry(id: string): void {
    this.#edge(id, this.#entries.get(id)?.parentID, true);
    this.#entries.delete(id);
    this.#invalidateTurnLease(id);
  }
}
