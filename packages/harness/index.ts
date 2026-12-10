// SPDX-License-Identifier: LGPL-3.0-only
export type { PluginStorage } from "./plugin-storage.ts";
import {
  type DigestIndexDelta,
  type IndexEntry,
  type IndexMetadata,
  sessionAncestors,
  type SessionMetadata,
} from "@otk/protocol";
import { assertServingTurn, runServingTurn } from "./serving-turn.ts";

type CatalogMerge = (
  entry: SessionMetadata,
  current: IndexMetadata | undefined,
) => SessionMetadata;

/** Captured from the publication owner; none of the staged rows are readable. */
export type IndexPublicationDependency = {
  current(): boolean;
  committed(directory: string): boolean;
  admit(
    directories: ReadonlySet<string>,
    current: () => boolean,
  ): Promise<boolean>;
  track?(publication: Promise<void>): void;
};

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

export type NativeIndexWitness = {
  id: string;
  parentID?: string;
  terminal?: number;
  /** Exact metadata directory, only when this operation will publish a row. */
  directory?: string;
};

/** The adapter's index port excludes aggregate turn-loader and lease ownership. */
export type SessionIndexView =
  & Omit<SessionIndex, "turnLoader" | "retainTurns" | "metadataIDs">
  & {
    /** Worker composition only. Join before publishing a native fact or its
     * dependent events. The unchanged/owned path returns synchronously. */
    admitLive?(
      witness: NativeIndexWitness,
      current: () => boolean,
    ): boolean | Promise<boolean>;
    publishAcknowledgedCatalog?(
      entries: readonly SessionMetadata[],
      merge: CatalogMerge | undefined,
      current: () => boolean,
    ): Promise<void>;
    publishDigest?(
      delta: DigestIndexDelta,
      current: () => boolean,
    ): boolean | Promise<boolean>;
  };

/** Authoritative metadata storage; the application may lend a scoped view. */
export class SessionIndex {
  publicationPacket(apply: () => void): void {
    apply();
  }
  /** A bounded startup packet may share one durable admission in core. */
  startupPacket(
    apply: () => void,
    _historyBudgetMs?: number,
    _current?: () => boolean,
  ): void | Promise<number> {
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
  #unpublished = new Map<string, object>();
  #replacement?: object;
  protected publicationDependency(): IndexPublicationDependency | undefined {
    return undefined;
  }

  #installAfterAdmission(
    rows: readonly SessionMetadata[],
    current: () => boolean,
    install: (valid: (row: SessionMetadata) => boolean) => void,
    replace = false,
  ): void | Promise<void> {
    if (!current()) return;
    this.#replacement = undefined;
    if (replace) this.#unpublished.clear();
    const dependency = this.publicationDependency();
    if (dependency && !dependency.current()) return;
    const needed = new Set<string>();
    for (const { id, directory } of rows) {
      this.#unpublished.delete(id);
      if (dependency && !dependency.committed(directory)) needed.add(directory);
    }
    const active = () => current() && (!dependency || dependency.current());
    const committed = ({ directory }: SessionMetadata) =>
      active() && (!dependency || dependency.committed(directory));
    if (!dependency || !needed.size) return install(committed);

    const token = {};
    if (replace) this.#replacement = token;
    else for (const { id } of rows) this.#unpublished.set(id, token);
    const owns = (id: string) =>
      replace
        ? this.#replacement === token
        : this.#unpublished.get(id) === token;
    const live = () =>
      active() &&
      (replace ? this.#replacement === token : rows.some(({ id }) => owns(id)));
    const pending = dependency.admit(needed, live).then(async (accepted) => {
      if (!accepted || !live()) return;
      await runServingTurn(function installAcknowledgedIndexRows() {
        if (live()) install((row) => owns(row.id) && committed(row));
      });
    }).finally(() => {
      if (replace && this.#replacement === token) this.#replacement = undefined;
      for (const { id } of rows) {
        if (this.#unpublished.get(id) === token) this.#unpublished.delete(id);
      }
    });
    // Callback-only producers can ignore the join. The owner reports failed
    // admissions; callers that join still receive the original rejection.
    void pending.catch(() => {});
    dependency.track?.(pending);
    return pending;
  }
  #children = new Map<string, Set<string>>();
  #turnInterest = new Map<string, number>();
  /** Set by an owner that keeps turn detail durably (the digest store). Then
   * unleased turn detail is not resident here: a lease loads it from the owner. */
  turnLoader?: (id: string) => void;
  /** Lease turn detail for one identity; released detail leaves the index. */
  retainTurns(id: string): () => void {
    const count = this.#turnInterest.get(id) ?? 0;
    this.#turnInterest.set(id, count + 1);
    if (!count) this.turnLoader?.(id);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.#turnInterest.get(id) ?? 1) - 1;
      if (remaining > 0) {
        this.#turnInterest.set(id, remaining);
        return;
      }
      this.#turnInterest.delete(id);
      const entry = this.#entries.get(id);
      if (!this.turnLoader || !entry) return;
      if (!Object.keys(entry.digest.turns).length) return;
      this.#entries.set(
        id,
        immutable({ ...entry, digest: { ...entry.digest, turns: {} } }),
      );
    };
  }
  #resident(id: string): boolean {
    return !this.turnLoader || this.#turnInterest.has(id);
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
  /** Lazy owner-side walk; does not materialize or clone index entries. */
  metadataIDs(): IterableIterator<string> {
    return this.#entries.keys();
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
  reset(
    entries: SessionMetadata[],
    current: () => boolean = () => true,
  ): void | Promise<void> {
    const rows = entries.map((entry) => structuredClone(entry));
    return this.#installAfterAdmission(rows, current, (valid) => {
      if (rows.every(valid)) this.#reset(rows);
    }, true);
  }
  #reset(entries: SessionMetadata[]): void {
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
  resetMetadata(
    entries: readonly SessionMetadata[],
    current?: () => boolean,
  ): void | Promise<void> {
    return this.upsertCatalog(entries, undefined, current);
  }
  /** Admit a packet before publishing it, without exposing future rows or edges. */
  upsertCatalog(
    entries: readonly SessionMetadata[],
    merge?: CatalogMerge,
    current?: () => boolean,
  ): void | Promise<void> {
    return this.publishCatalog(entries, merge, undefined, current);
  }
  protected publishCatalog(
    entries: readonly SessionMetadata[],
    merge?: CatalogMerge,
    admit?: (entry: SessionMetadata) => boolean,
    current: () => boolean = () => true,
    applyPacket?: (publish: () => number) => void,
  ): void | Promise<void> {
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
      return [{ entry: merge ? structuredClone(entry) : next, previous, next }];
    });
    if (!changes.length) return;
    const rows = changes.map(({ next }) => next);
    return this.#installAfterAdmission(rows, current, (valid) => {
      const publish = () => {
        let published = 0;
        this.admitCatalog(rows.filter(valid));
        packet: for (const change of changes) {
          const { entry } = change;
          let { previous, next } = change;
          if (!valid(next)) continue;
          // Rebase on a digest or live overlay installed while this packet waited.
          let live = this.#entries.get(entry.id);
          while (live !== previous) {
            previous = live;
            next = prepare(entry, previous);
            if (
              next.id !== entry.id || !valid(next) || (admit && !admit(next))
            ) {
              continue packet;
            }
            this.admitCatalog([next]);
            live = this.#entries.get(entry.id);
          }
          // Synchronous observers may retire the producer or supersede a key.
          if ((!admit || admit(next)) && valid(next)) {
            this.#publishUpsert(next, previous);
            published++;
          }
        }
        return published;
      };
      if (applyPacket) applyPacket(publish);
      else publish();
    });
  }
  upsertMetadata(
    entry: SessionMetadata,
    current?: () => boolean,
  ): void | Promise<void> {
    return this.upsert(entry, current);
  }
  upsert(
    entry: SessionMetadata,
    current: () => boolean = () => true,
  ): void | Promise<void> {
    const before = this.#entries.get(entry.id);
    const staged = this.#materialize(entry, before);
    return this.#installAfterAdmission([staged], current, (valid) => {
      const previous = this.#entries.get(staged.id);
      const next = previous === before
        ? staged
        : this.#materialize(staged, previous);
      if (valid(next)) this.#publishUpsert(next, previous);
    });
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
  applyDigest(delta: DigestIndexDelta): boolean {
    const entry = this.#entries.get(delta.id);
    if (!entry || delta.revision < entry.digest.revision) return false;
    const previous = entry;
    const merge = this.#resident(delta.id) &&
      (!!Object.keys(delta.turns.upsert).length || !!delta.turns.remove.length);
    const turns = merge
      ? { ...entry.digest.turns, ...structuredClone(delta.turns.upsert) }
      : entry.digest.turns;
    if (merge) { for (const id of delta.turns.remove) delete turns[id]; }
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
    this.#entries.set(delta.id, immutable(next));
    this.published(
      this.#entries.get(delta.id)!,
      previous,
      immutable(structuredClone(delta)),
    );
    for (const listener of this.#digestListeners) listener(delta.id);
    return true;
  }
  remove(id: string): void {
    this.#replacement = undefined;
    this.#unpublished.delete(id);
    this.#edge(id, this.#entries.get(id)?.parentID, true);
    this.#entries.delete(id);
    this.removed(id);
    this.#topology(id);
  }
}
