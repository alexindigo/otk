// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DigestIndexDelta,
  IndexEntry,
  IndexMetadata,
  IndexOp,
  SessionMetadata,
} from "@otk/protocol";
import type { ServerFrame } from "@otk/protocol";
import {
  assertServingTurn,
  SessionIndex,
  type SessionIndexView,
} from "@otk/harness";
import type { StoreWrite } from "@otk/store";
import { SessionHierarchy } from "./session-hierarchy.ts";
import type { SectionObserver } from "../diagnostics.ts";
import type { OwnershipMap, SessionAdmission } from "./ownership.ts";
type ProjectMetadataListener = (
  project: import("@otk/harness").ProjectMetadata,
  source: "event" | "reply",
  instance: string,
) => boolean;
type StartupFinishes = (
  rows: readonly SessionMetadata[],
) => ((tx: StoreWrite) => void) | undefined;
type ProjectDirectoryAuthorityListener = (
  directory: string,
  authority: "current" | "unknown",
  instance: string,
) => void;
export class IndexStore extends SessionIndex {
  requestID?: (
    session: string,
    kind: "permission" | "question" | "form",
    native: string,
  ) => string;
  #owners?: OwnershipMap;
  #stopTransfer?: () => void;
  #defaultInstance = "";
  get defaultInstance(): string {
    return this.#defaultInstance;
  }
  bindProjectOwners(owners: OwnershipMap, defaultInstance: string): void {
    if (this.#owners !== owners) {
      this.#stopTransfer?.();
      this.#owners = owners;
      this.#stopTransfer = owners.observeTransfer(
        (ids, fromInstance, toInstance) => {
          this.transferOwner(ids, fromInstance, toInstance);
        },
      );
    }
    this.#defaultInstance = defaultInstance;
  }
  projectInstance(id: string): string {
    return this.sessionInstance(id) ?? this.#defaultInstance;
  }
  sessionInstance(id: string): string | undefined {
    return this.#owners?.get(id);
  }

  refreshPlacement(id: string): void {
    const row = this.getMetadata(id);
    const owner = this.#owners?.placement(id);
    if (row && owner) {
      this.upsertMetadata({
        ...row,
        ownerKind: owner.kind,
        ownerSource: owner.source,
      });
    }
  }
  readonly hierarchy = new SessionHierarchy((id) => this.projectInstance(id));

  /** A port, not another index. All writes reuse the aggregate publication hooks. */
  scoped(admission: SessionAdmission): SessionIndexView {
    const { active, owns, claim, allows, instanceID } = admission;
    let startup: {
      rows: SessionMetadata[];
      latest: Map<string, SessionMetadata>;
    } | undefined;
    const admit = ({ id, parentID }: SessionMetadata) => claim(id, parentID);
    const admitInventory = ({ id, parentID, status }: SessionMetadata) =>
      claim(id, parentID, { inventory: true, status });
    const tag = (entry: SessionMetadata): SessionMetadata => {
      const value = admission.placement?.(entry.id) ??
        (entry.parentID ? admission.placement?.(entry.parentID) : undefined);
      return {
        ...entry,
        owner: instanceID,
        ...(value ? { ownerKind: value.kind, ownerSource: value.source } : {}),
      };
    };
    const upsert = (entry: SessionMetadata) => {
      if (startup) {
        const options = { inventory: true, status: entry.status };
        if (
          !allows(entry.id, options) ||
          entry.parentID && !allows(entry.parentID, options)
        ) {
          return;
        }
        const next = tag(entry);
        startup.rows.push(next);
        startup.latest.set(entry.id, next);
        return;
      }
      if (admit(entry)) this.upsertMetadata(tag(entry));
    };
    const startupPacket = (apply: () => void) => {
      assertServingTurn();
      if (!active()) return;
      if (startup) return apply();
      if (!admission.claimPacket) {
        return this.publicationPacket(apply);
      }
      const started = performance.now();
      this.diagnostics?.("index:startup-packet-start", 0);
      const packet = startup = { rows: [], latest: new Map() };
      try {
        apply();
      } finally {
        startup = undefined;
      }
      const staged = performance.now();
      const rows = admission.claimPacket(
        packet.rows,
        (rows) =>
          this.#startupFinishes?.(
            rows.filter((row) => !this.snapshotEntry(row.id)?.deleted),
          ),
      );
      const committed = performance.now();
      this.publicationPacket(() => {
        for (const row of rows) {
          if (!active()) break;
          this.upsertMetadata(row);
        }
      });
      const published = performance.now();
      this.diagnostics?.("index:startup-staging", staged - started);
      this.diagnostics?.("index:startup-transaction", committed - staged);
      this.diagnostics?.("index:startup-publication", published - committed);
      this.diagnostics?.("index:startup-packet", published - started);
    };
    const catalog = (
      entries: readonly SessionMetadata[],
      merge?: Parameters<SessionIndexView["upsertCatalog"]>[1],
    ) =>
      this.publishCatalog(
        entries.map(tag),
        merge && ((entry, previous) => tag(merge(entry, previous))),
        admitInventory,
      );
    const snapshotEntries = () =>
      active()
        ? Object.freeze(this.snapshotEntries().filter(({ id }) => owns(id)))
        : [];
    return {
      startupPacket,
      publicationPacket: (apply) => {
        if (active()) this.publicationPacket(apply);
      },
      get: (id) => owns(id) ? this.get(id) : undefined,
      getMetadata: (id) =>
        startup?.latest.get(id) ??
          (owns(id) ? this.getMetadata(id) : undefined),
      helper: (id) => owns(id) ? this.helper(id) : undefined,
      snapshotEntry: (id) => owns(id) ? this.snapshotEntry(id) : undefined,
      snapshotEntries,
      *values() {
        for (const entry of snapshotEntries()) {
          if (!active()) return;
          yield structuredClone(entry);
        }
      },
      ancestors: (id) => owns(id) ? this.ancestors(id).filter(owns) : [],
      descendants: (id) =>
        owns(id) ? new Set([...this.descendants(id)].filter(owns)) : new Set(),
      observeDigest: (listener) =>
        this.observeDigest((id) => {
          if (owns(id)) listener(id);
        }),
      observeTopology: (listener) =>
        this.observeTopology((id, parentID) => {
          if (owns(id)) {
            listener(id, parentID && owns(parentID) ? parentID : undefined);
          }
        }),
      applyDigest: (delta, sequence) =>
        allows(delta.id) && owns(delta.id) && this.applyDigest(delta, sequence),
      upsert,
      upsertMetadata: upsert,
      upsertCatalog: catalog,
      resetMetadata: (entries) => catalog(entries),
      withdrawDeliveries: (ids) => {
        const owned = ids.filter((id) => allows(id) && owns(id));
        if (owned.length) this.withdrawDeliveries(owned);
      },
      remove: (id) => {
        if (claim(id)) this.remove(id);
      },
      reset: (entries) => {
        if (!active()) return;
        const accepted = entries.filter(admitInventory).map(tag);
        // A partial/conflicting inventory is not evidence to evict anything.
        if (accepted.length !== entries.length) {
          return catalog(accepted);
        }
        const current = this.snapshotEntries();
        if (current.every(({ id }) => owns(id))) {
          return this.reset(accepted);
        }
        const retained = new Set(accepted.map(({ id }) => id));
        for (const { id } of current) {
          if (owns(id) && !retained.has(id)) this.remove(id);
        }
        return catalog(accepted);
      },
    };
  }
  #catalogs = new Map<string, readonly IndexMetadata[]>();
  /** Project-local structural inputs; never copy digests or retained turns. */
  catalog(directory: string): readonly IndexMetadata[] {
    let value = this.#catalogs.get(directory);
    if (!value) {
      value = this.snapshotEntries().filter((entry) =>
        entry.directory === directory
      )
        .map(({ digest: _digest, ...metadata }) => metadata);
      this.#catalogs.set(directory, value);
    }
    return value;
  }
  /** Retire a live partition without changing durable session identity or history. */
  evictInstance(owns: (id: string) => boolean, instanceID?: string): number {
    const entries = this.snapshotEntries().filter(({ id }) => owns(id));
    this.publicationPacket(() => {
      for (const { id, directory } of entries) {
        this.evictEntry(id);
        this.hierarchy.remove(id);
        this.#catalogs.delete(directory);
        this.#inventoryChanged = true;
        for (const listener of this.#departures) listener(id);
        this.#queue({ op: "evict", id });
      }
      if (instanceID !== undefined) {
        for (const listener of this.#retiredInstances) listener(instanceID);
      }
    });
    this.flush();
    return entries.length;
  }
  flush(): void {
    this.#flush();
  }
  #authority = new Set<
    (value: "current" | "stale" | "unknown", instance: string) => void
  >();
  observeAuthority(
    listener: (
      value: "current" | "stale" | "unknown",
      instance: string,
    ) => void,
  ): () => void {
    this.#authority.add(listener);
    return () => {
      this.#authority.delete(listener);
    };
  }
  projectAuthority(
    value: "current" | "stale" | "unknown",
    instance = this.defaultInstance,
  ): void {
    for (const listener of this.#authority) listener(value, instance);
  }
  #seeds = new Set<
    (
      values: readonly import("@otk/harness").ProjectSeed[],
      instance: string,
      current?: () => boolean,
    ) => void | Promise<void>
  >();
  observeSeeds(
    listener: (
      values: readonly import("@otk/harness").ProjectSeed[],
      instance: string,
      current?: () => boolean,
    ) => void | Promise<void>,
  ): () => void {
    this.#seeds.add(listener);
    return () => {
      this.#seeds.delete(listener);
    };
  }
  projectSeeds(
    values: readonly import("@otk/harness").ProjectSeed[],
    instance = this.defaultInstance,
    current?: () => boolean,
  ): void | Promise<void> {
    let pending: Promise<void> | undefined;
    for (const listener of this.#seeds) {
      const deliver = () => {
        if ((current?.() ?? true) && this.#seeds.has(listener)) {
          return listener(values, instance, current);
        }
      };
      const result = pending ? pending.then(deliver) : deliver();
      if (result) pending = result;
    }
    return pending;
  }
  #scopeAuthority?: ProjectDirectoryAuthorityListener;
  observeProjectDirectoryAuthority(
    listener: ProjectDirectoryAuthorityListener,
  ): () => void {
    this.#scopeAuthority = listener;
    return () => {
      if (this.#scopeAuthority === listener) this.#scopeAuthority = undefined;
    };
  }
  projectDirectoryAuthority(
    directory: string,
    authority: "current" | "unknown",
    instance = this.defaultInstance,
  ): void {
    this.#scopeAuthority?.(directory, authority, instance);
  }
  #projectMetadata?: ProjectMetadataListener;
  observeProjectMetadata(
    listener: ProjectMetadataListener,
  ): () => void {
    this.#projectMetadata = listener;
    return () => {
      this.#projectMetadata = undefined;
    };
  }
  projectMetadata(
    project: import("@otk/harness").ProjectMetadata,
    source: "event" | "reply",
    instance = this.defaultInstance,
  ): boolean {
    return this.#projectMetadata?.(project, source, instance) ?? false;
  }
  constructor(readonly diagnostics?: SectionObserver) {
    super();
  }
  #catalogAdmission = new Set<(entries: readonly IndexEntry[]) => void>();
  #runPacket?: (apply: () => void) => void;
  #startupFinishes?: StartupFinishes;
  batchStartupFinishes(prepare: StartupFinishes): () => void {
    this.#startupFinishes = prepare;
    return () => {
      if (this.#startupFinishes === prepare) this.#startupFinishes = undefined;
    };
  }
  batchPublications(run: (apply: () => void) => void): () => void {
    this.#runPacket = run;
    return () => {
      if (this.#runPacket === run) this.#runPacket = undefined;
    };
  }
  override publicationPacket(apply: () => void): void {
    if (this.#runPacket) this.#runPacket(apply);
    else super.publicationPacket(apply);
  }
  /** Durable admission runs before publishing catalog row observations. */
  observeCatalogAdmission(
    listener: (entries: readonly IndexEntry[]) => void,
  ): () => void {
    this.#catalogAdmission.add(listener);
    return () => this.#catalogAdmission.delete(listener);
  }
  #deliveryWithdrawals = new Set<(ids: readonly string[]) => void>();
  observeDeliveryWithdrawal(
    listener: (ids: readonly string[]) => void,
  ): () => void {
    this.#deliveryWithdrawals.add(listener);
    return () => this.#deliveryWithdrawals.delete(listener);
  }
  override withdrawDeliveries(ids: readonly string[]): void {
    if (!ids.length) return;
    for (const listen of this.#deliveryWithdrawals) listen(ids);
  }
  protected override admitCatalog(entries: readonly IndexEntry[]): void {
    for (const listen of this.#catalogAdmission) listen(entries);
  }
  #observers = new Set<
    (entry: IndexEntry, previous?: IndexEntry, delta?: DigestIndexDelta) => void
  >();
  #removals = new Set<(id: string) => void>();
  #departures = new Set<(id: string) => void>();
  #retiredInstances = new Set<(instance: string) => void>();
  #directories = new Set<(directories: Iterable<string>) => void>();
  /** Admission runs after identity observation and before socket publication. */
  observeDirectories(
    listener: (directories: Iterable<string>) => void,
  ): () => void {
    this.#directories.add(listener);
    return () => this.#directories.delete(listener);
  }
  /** Native removal alone permits durable cleanup. */
  observeRemoval(listener: (id: string) => void): () => void {
    this.#removals.add(listener);
    return () => {
      this.#removals.delete(listener);
    };
  }
  /** In-memory projections retire rows on either deletion or eviction. */
  observeDeparture(listener: (id: string) => void): () => void {
    this.#departures.add(listener);
    return () => this.#departures.delete(listener);
  }
  observeInstanceEviction(listener: (instance: string) => void): () => void {
    this.#retiredInstances.add(listener);
    return () => this.#retiredInstances.delete(listener);
  }
  /** Synchronous immutable snapshots preserve transitions without copying history. */
  observe(
    listener: (
      entry: IndexEntry,
      previous?: IndexEntry,
      delta?: DigestIndexDelta,
    ) => void,
  ): () => void {
    this.#observers.add(listener);
    return () => this.#observers.delete(listener);
  }
  #listeners = new Set<(frame: ServerFrame) => void>();
  #inventory = new Set<() => void>();
  #inventoryChanged = false;
  observeInventory(listener: () => void): () => void {
    this.#inventory.add(listener);
    return () => this.#inventory.delete(listener);
  }
  #pending: IndexOp[] = [];
  #scheduled = false;
  rev = 0;
  listen(listener: (frame: ServerFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  taskFamilies(
    roots: readonly string[],
  ): import("@otk/protocol").TaskProjectionReceipt["index"] {
    const ids = new Set(roots.flatMap((id) => [...this.descendants(id)]));
    const families = [...ids].flatMap((id) => {
      const hierarchy = this.hierarchy.node(id);
      return hierarchy ? [{ id, hierarchy }] : [];
    });
    return { revision: this.hierarchy.revision, families };
  }
  snapshot(): Extract<ServerFrame, { t: "index.snapshot" }> {
    const start = performance.now();
    // A replacement baseline must never precede a queued patch it already covers.
    this.#flush();
    const frame: Extract<ServerFrame, { t: "index.snapshot" }> = {
      t: "index.snapshot",
      rev: this.rev,
      entries: [...this.snapshotEntries()],
    };
    this.diagnostics?.("index:snapshot", performance.now() - start);
    return frame;
  }
  protected override resetPublished(
    entries: IndexEntry[],
    previous: ReadonlyMap<string, IndexEntry>,
  ): void {
    const start = performance.now();
    this.#inventoryChanged = true;
    this.#catalogs.clear();
    this.#pending = [];
    this.hierarchy.reset(entries);
    const changes = entries.map((entry) => ({
      entry,
      previous: previous.get(entry.id),
    }));
    for (const { entry, previous } of changes) {
      for (const listener of this.#observers) {
        listener(entry, previous);
      }
    }
    const directories = new Set(entries.map((entry) => entry.directory));
    for (const listen of this.#directories) listen(directories);
    this.rev++;
    // Observer writes are represented by this replacement snapshot too.
    this.#pending = [];
    this.#emit(this.snapshot());
    this.diagnostics?.("index:reset", performance.now() - start);
  }
  protected override published(
    entry: IndexEntry,
    previous?: IndexEntry,
    delta?: DigestIndexDelta,
  ): void {
    const start = performance.now();
    if (
      !previous || entry.owner !== previous.owner ||
      entry.ownerKind !== previous.ownerKind ||
      entry.parentID !== previous.parentID ||
      entry.directory !== previous.directory ||
      entry.deleted !== previous.deleted
    ) {
      this.#inventoryChanged = true;
    }
    if (!delta) {
      this.hierarchy.entry(entry);
      if (previous && entry.owner !== previous.owner) {
        this.hierarchy.invalidate();
      }
    }
    if (
      !delta ||
      JSON.stringify(entry.deleted) !== JSON.stringify(previous?.deleted)
    ) {
      this.#catalogs.delete(entry.directory);
      if (previous) this.#catalogs.delete(previous.directory);
    }
    for (const listener of this.#observers) {
      listener(entry, previous, delta);
    }
    if (entry.directory !== previous?.directory) {
      for (const listen of this.#directories) listen([entry.directory]);
    }
    this.#queue(
      delta ? { op: "digest", ...delta } : { op: "upsert", entry },
    );
    this.diagnostics?.("index:observers", performance.now() - start);
  }
  protected override removed(id: string): void {
    this.#inventoryChanged = true;
    this.hierarchy.remove(id);
    this.#catalogs.clear();
    for (const listener of this.#removals) listener(id);
    for (const listener of this.#departures) listener(id);
    this.#queue({ op: "remove", id });
  }
  #emit(frame: ServerFrame): void {
    if (this.#inventoryChanged) {
      this.#inventoryChanged = false;
      for (const listener of this.#inventory) listener();
    }
    for (const listener of this.#listeners) listener(frame);
  }
  #flush(): void {
    if (!this.#pending.length) return;
    this.#emit({
      t: "index.patch",
      rev: this.rev,
      ops: this.#pending.splice(0),
    });
  }
  #queue(op: IndexOp): void {
    this.rev++;
    this.#pending.push(op);
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      this.#flush();
    });
  }
}
