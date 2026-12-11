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

type LifetimeChange = {
  id: string;
  before?: IndexEntry;
  kind: "metadata" | "digest-live" | "deleted" | "recover-delete";
  owner?: string;
};

/** A delayed verdict supplies a witness to recheck in the install turn. */
export type IndexLifetimeDependency = {
  current(): boolean;
  admit(change: LifetimeChange): boolean | Promise<() => boolean>;
  track(work: Promise<unknown>): void;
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

// A failed packet must still join writes it already submitted for other keys.
async function joinLifetime<T>(pending: Promise<T>[]): Promise<T[]> {
  return (await Promise.allSettled(pending)).map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

export type NativeIndexWitness = {
  id: string;
  parentID?: string;
  terminal?: number;
  /** Exact metadata directory, only when this operation will publish a row. */
  directory?: string;
};

/** After packet acknowledgement, evaluate each row just before handling it. */
export type NativeIndexVerdict = (row: number) => boolean | Promise<boolean>;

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
    admitLivePacket?(
      witnesses: readonly NativeIndexWitness[],
      current: () => boolean,
    ): NativeIndexVerdict | Promise<NativeIndexVerdict>;
    publishAcknowledgedCatalog?(
      entries: readonly SessionMetadata[],
      merge: CatalogMerge | undefined,
      current: () => boolean,
    ): Promise<void>;
    publishDigest?(
      delta: DigestIndexDelta,
      current: () => boolean,
      lifetimeInstalled?: (deleted: boolean) => void,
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

  protected lifetimeDependency(): IndexLifetimeDependency | undefined {
    return undefined;
  }

  #lifetime = new Map<string, Promise<unknown>>();
  #leaseVersions = new WeakMap<IndexEntry, object>();

  #currentRow(id: string, before?: IndexEntry): boolean {
    const live = this.#entries.get(id);
    if (live === before) return true;
    const version = before && this.#leaseVersions.get(before);
    return !!version && !!live && this.#leaseVersions.get(live) === version;
  }

  /** The only path from a staged lifetime fact to a readable index mutation.
   * Unrelated keys do not join the same tail; an atomic replacement only joins
   * its own inventory. Neither a Directory write nor a predecessor holds a turn. */
  #installLifetime<T extends boolean | void>(
    ids: readonly string[],
    current: () => boolean,
    prepare: () => readonly LifetimeChange[] | undefined,
    install: () => T,
    cancelled: T,
  ): T | Promise<T> {
    const dependency = this.lifetimeDependency();
    const active = () => current() && (!dependency || dependency.current());
    if (!active()) return cancelled;
    if (!dependency) return prepare() ? install() : cancelled;
    const run = (): T | Promise<T> => {
      if (!active()) return cancelled;
      const changes = prepare();
      if (!changes) return cancelled;
      const pending: Promise<() => boolean>[] = [];
      for (const change of changes) {
        const ack = dependency.admit(change);
        if (typeof ack !== "boolean") pending.push(ack);
        else if (!ack) {
          // Earlier keys in an atomic packet may already have submitted work.
          return pending.length
            ? joinLifetime(pending).then(() => cancelled)
            : cancelled;
        }
      }
      const stillCurrent = () =>
        active() &&
        changes.every(({ id, before }) => this.#currentRow(id, before));
      if (!pending.length) return stillCurrent() ? install() : cancelled;
      return joinLifetime(pending).then((verdicts) =>
        runServingTurn(function installAcknowledgedLifetime() {
          return {
            result: stillCurrent() && verdicts.every((verdict) => verdict())
              ? install()
              : cancelled,
          };
        }).then(({ result }) => result)
      );
    };
    const previous = [...new Set(ids.map((id) => this.#lifetime.get(id)))]
      .filter(
        (tail) => tail !== undefined,
      );
    const next = previous.length
      ? Promise.allSettled(previous).then(() =>
        runServingTurn(() => ({ work: run() })).then(({ work }) => work)
      )
      : run();
    if (!(next instanceof Promise)) return next;
    const result = next.finally(() => {
      for (const id of ids) {
        if (this.#lifetime.get(id) === result) this.#lifetime.delete(id);
      }
    });
    for (const id of ids) this.#lifetime.set(id, result);
    void result.catch(() => {}); // Callback-only callers may ignore the join.
    dependency.track(result);
    return result;
  }

  #installAfterAdmission(
    rows: readonly SessionMetadata[],
    current: () => boolean,
    install: (valid: (row: SessionMetadata) => boolean) => void | Promise<void>,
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
      const { work } = await runServingTurn(
        function installAcknowledgedIndexRows() {
          return {
            work: live()
              ? install((row) => owns(row.id) && committed(row))
              : undefined,
          };
        },
      );
      await work;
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
      const next = immutable({
        ...entry,
        digest: { ...entry.digest, turns: {} },
      });
      // Dropping idle turn detail is not a new authoritative row.
      const version = this.#leaseVersions.get(entry) ?? {};
      this.#leaseVersions.set(entry, version);
      this.#leaseVersions.set(next, version);
      this.#entries.set(id, next);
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
      if (!rows.every(valid)) return;
      const ids = new Set([
        ...this.#entries.keys(),
        ...rows.map(({ id }) => id),
      ]);
      const retained = new Set(rows.map(({ id }) => id));
      function inventoryCurrent(index: SessionIndex): boolean {
        for (const id of index.#entries.keys()) if (!ids.has(id)) return false;
        return true;
      }
      return this.#installLifetime(
        [...ids],
        () => current() && rows.every(valid) && inventoryCurrent(this),
        () =>
          rows.map(({ id, owner }): LifetimeChange => ({
            id,
            before: this.#entries.get(id),
            owner,
            kind: "metadata",
          })),
        () => {
          // An omitted ID is just an eviction, including when there was an
          // in-flight publication for its previous row.
          for (const id of ids) {
            if (!retained.has(id)) this.#unpublished.delete(id);
          }
          this.#reset(rows);
        },
        undefined,
      );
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
      const pending: Promise<void>[] = [];
      let insidePacket = true;
      const publish = () => {
        let published = 0;
        this.admitCatalog(rows.filter(valid));
        for (const change of changes) {
          const { entry } = change;
          let { previous, next } = change;
          if (!valid(next)) continue;
          const work = this.#installLifetime(
            [entry.id],
            () => valid(next) && (!admit || admit(next)),
            () => {
              // Rebase on a digest or live overlay installed while we waited.
              for (;;) {
                const live = this.#entries.get(entry.id);
                if (live === previous) break;
                previous = live;
                next = prepare(entry, previous);
                if (
                  next.id !== entry.id || !valid(next) ||
                  (admit && !admit(next))
                ) {
                  return;
                }
                this.admitCatalog([next]);
              }
              return [{
                id: next.id,
                before: previous,
                owner: next.owner,
                kind: "metadata",
              }];
            },
            () => {
              const installRow = () => {
                this.#installMetadata(next, previous);
                return 1;
              };
              if (insidePacket) published += installRow();
              else if (applyPacket) applyPacket(installRow);
              else installRow();
            },
            undefined,
          );
          if (work) pending.push(work);
        }
        return published;
      };
      if (applyPacket) applyPacket(publish);
      else publish();
      insidePacket = false;
      if (!pending.length) return;
      const joined = joinLifetime(pending).then(() => {});
      void joined.catch(() => {});
      return joined;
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
      let previous = before, next = staged;
      return this.#installLifetime(
        [staged.id],
        () => valid(next),
        () => {
          previous = this.#entries.get(staged.id);
          next = previous === before
            ? staged
            : this.#materialize(staged, previous);
          return [{
            id: next.id,
            before: previous,
            owner: next.owner,
            kind: "metadata",
          }];
        },
        () => this.#installMetadata(next, previous),
        undefined,
      );
    });
  }
  #installMetadata(entry: IndexEntry, witnessed?: IndexEntry): void {
    const previous = this.#entries.get(entry.id);
    if (previous !== witnessed) entry = this.#materialize(entry, previous);
    this.#edge(entry.id, previous?.parentID, true);
    this.#entries.set(entry.id, entry);
    this.#edge(entry.id, entry.parentID);
    this.published(entry, previous);
    if (!previous || previous.parentID !== entry.parentID) {
      this.#topology(entry.id, entry.parentID);
    }
  }
  applyDigest(
    delta: DigestIndexDelta,
    lifetimeInstalled?: (deleted: boolean) => void,
  ): boolean {
    const result = this.stageDigest(delta, () => true, lifetimeInstalled);
    return typeof result === "boolean" ? result : true;
  }
  protected stageDigest(
    delta: DigestIndexDelta,
    current: () => boolean,
    lifetimeInstalled?: (deleted: boolean) => void,
  ): boolean | Promise<boolean> {
    const { id, revision } = delta;
    const before = this.#entries.get(id);
    if (!before || revision < before.digest.revision || !current()) {
      return false;
    }
    const result = this.#installLifetime(
      [id],
      () => current() && this.#entries.get(id)?.owner === before.owner,
      () => {
        const entry = this.#entries.get(id);
        if (!entry || revision < entry.digest.revision) return;
        return [{
          id,
          before: entry,
          owner: entry.owner,
          kind: delta.deleted ? "deleted" : "digest-live",
        }];
      },
      () => this.#installDigest(delta, lifetimeInstalled),
      false,
    );
    if (result instanceof Promise) delta = structuredClone(delta);
    return result;
  }
  #installDigest(
    delta: DigestIndexDelta,
    lifetimeInstalled?: (deleted: boolean) => void,
  ): boolean {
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
    // Use the actual predecessor, not the row visible when this delta queued.
    if (next.deleted || previous.deleted) lifetimeInstalled?.(!!next.deleted);
    return true;
  }
  remove(id: string): void {
    this.#evict(id);
  }
  #evict(id: string): void {
    this.#replacement = undefined;
    this.#unpublished.delete(id);
    this.#edge(id, this.#entries.get(id)?.parentID, true);
    this.#entries.delete(id);
    this.removed(id);
    this.#topology(id);
  }
  /** Native deletion is authoritative; ordinary inventory removal is not. */
  protected stageSessionDeletion(
    id: string,
    owner: string,
    current: () => boolean,
    mode: "remove" | "confirm" | "recover",
  ): boolean | Promise<boolean> {
    return this.#installLifetime(
      [id],
      current,
      () => [{
        id,
        before: this.#entries.get(id),
        owner,
        kind: mode === "recover" ? "recover-delete" : "deleted",
      }],
      () => {
        if (mode === "remove") this.#evict(id);
        return true;
      },
      false,
    );
  }
}
