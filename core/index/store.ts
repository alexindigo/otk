// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DigestIndexDelta,
  IndexEntry,
  IndexMetadata,
  IndexOp,
  SessionMetadata,
} from "@otk/protocol";
import type { ServerFrame } from "@otk/protocol";
import { enrichHistoricalTerminal, latestTerminal } from "@otk/protocol";
import {
  assertServingTurn,
  type IndexLifetimeDependency,
  type IndexPublicationDependency,
  type NativeIndexVerdict,
  type NativeIndexWitness,
  SessionIndex,
  type SessionIndexView,
} from "@otk/harness";
import type { StoreWrite } from "@otk/store";
import { SessionHierarchy } from "./session-hierarchy.ts";
import type { SectionObserver } from "../diagnostics.ts";
import type { OwnershipMap, SessionAdmission } from "./ownership.ts";
import {
  planStartupHistory,
  publishAcknowledgedStartupHistory,
  type StartupHistoryCommit,
  type StartupHistoryResult,
} from "../storage/startup-history-plan.ts";
import type { StartupHistoryCommand } from "@otk/store";
type ProjectMetadataListener = (
  project: import("@otk/harness").ProjectMetadata,
  source: "event" | "reply",
  instance: string,
) => boolean;
type StartupFinishes = (
  rows: readonly SessionMetadata[],
) => ((tx: StoreWrite) => void) | undefined;
type StartupHistoryPort = {
  owner(id: string): string | undefined;
  terminal(id: string): number;
  write(
    command: StartupHistoryCommand,
    lane: "interactive" | "catchup",
  ): Promise<StartupHistoryCommit>;
  apply(result: StartupHistoryResult, instance: string): void;
  observeCommit?(timing: StartupHistoryCommit["timing"]): void;
};
export class IndexStore extends SessionIndex {
  #lifetimePort?: IndexLifetimeDependency;
  bindLifetimeAdmission(port: IndexLifetimeDependency): () => void {
    this.#lifetimePort = port;
    return () => {
      if (this.#lifetimePort === port) this.#lifetimePort = undefined;
    };
  }
  protected override lifetimeDependency(): IndexLifetimeDependency | undefined {
    const port = this.#lifetimePort;
    return port && {
      ...port,
      current: () => this.#lifetimePort === port && port.current(),
    };
  }
  publishDigest(
    delta: DigestIndexDelta,
    current: () => boolean = () => true,
    lifetimeInstalled?: (deleted: boolean) => void,
  ): boolean | Promise<boolean> {
    return this.stageDigest(delta, current, lifetimeInstalled);
  }

  deleteSession(
    scope: SessionAdmission,
    id: string,
    current: () => boolean,
    mode: "remove" | "confirm" | "recover",
  ): boolean | Promise<boolean> {
    if (!current() || !scope.active()) return false;
    if (mode === "remove" ? !scope.claim(id) : !scope.owns(id)) return false;
    return this.stageSessionDeletion(
      id,
      scope.instanceID,
      () => current() && scope.active() && scope.owns(id),
      mode,
    );
  }

  #directoryAdmission?: () => IndexPublicationDependency;
  bindDirectoryAdmission(port: () => IndexPublicationDependency): () => void {
    this.#directoryAdmission = port;
    return () => {
      if (this.#directoryAdmission === port) {
        this.#directoryAdmission = undefined;
      }
    };
  }
  protected override publicationDependency():
    | IndexPublicationDependency
    | undefined {
    const port = this.#directoryAdmission;
    if (!port) return;
    const dependency = port();
    return {
      ...dependency,
      current: () => this.#directoryAdmission === port && dependency.current(),
    };
  }
  requestID?: (
    session: string,
    kind: "permission" | "question" | "form",
    native: string,
  ) => string;
  #owners?: OwnershipMap;
  #defaultInstance = "";
  get defaultInstance(): string {
    return this.#defaultInstance;
  }
  bindProjectOwners(owners: OwnershipMap, defaultInstance: string): void {
    this.#owners = owners;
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
  scoped(
    admission: SessionAdmission,
    acceptCatalog?: (entry: SessionMetadata) => boolean,
  ): SessionIndexView {
    const { active, owns, claim, allows, instanceID } = admission;
    let startup: {
      rows: SessionMetadata[];
      latest: Map<string, SessionMetadata>;
    } | undefined;
    const admit = ({ id, parentID }: SessionMetadata) => claim(id, parentID);
    const tag = (entry: SessionMetadata): SessionMetadata => {
      const value = admission.placement?.(entry.id) ??
        (entry.parentID ? admission.placement?.(entry.parentID) : undefined);
      return {
        ...entry,
        owner: instanceID,
        ...(value ? { ownerKind: value.kind, ownerSource: value.source } : {}),
      };
    };
    const upsert = (entry: SessionMetadata, current = () => true) => {
      if (!current()) return;
      if (startup) {
        if (!allows(entry.id) || entry.parentID && !allows(entry.parentID)) {
          return;
        }
        const next = tag(entry);
        startup.rows.push(next);
        startup.latest.set(entry.id, next);
        return;
      }
      if (admit(entry)) {
        return this.upsertMetadata(
          tag(entry),
          () =>
            active() && current() &&
            (!this.#directoryAdmission && !this.#lifetimePort ||
              owns(entry.id) && (!entry.parentID || owns(entry.parentID))),
        );
      }
    };
    const startupPacket = (
      apply: () => void,
      historyBudgetMs?: number,
      current = () => true,
    ) => {
      assertServingTurn();
      const live = () => active() && current();
      if (!live()) return;
      if (startup) return apply();
      const writer = this.#historyWriter;
      if (!writer && !admission.claimPacket) {
        return this.publicationPacket(apply);
      }
      const started = performance.now();
      this.diagnostics?.("index:startup-packet-start", 0);
      if (historyBudgetMs !== undefined) {
        this.diagnostics?.("index:history-slice-start", 0);
      }
      const packet = startup = { rows: [], latest: new Map() };
      try {
        apply();
      } finally {
        startup = undefined;
      }
      const staged = performance.now();
      if (writer) {
        return this.#publishWorkerHistory(
          packet.rows,
          instanceID,
          live,
          writer,
          started,
          historyBudgetMs,
        );
      }
      const rows = admission.claimPacket!(
        packet.rows,
        (rows) =>
          this.#startupFinishes?.(
            rows.filter((row) => !this.snapshotEntry(row.id)?.deleted),
          ),
      );
      const committed = performance.now();
      let publishedRows = 0;
      this.publicationPacket(() => {
        for (const row of rows) {
          if (!active()) break;
          this.upsertMetadata(row);
          publishedRows++;
        }
      });
      const published = performance.now();
      this.diagnostics?.("index:startup-staging", staged - started);
      this.diagnostics?.("index:startup-transaction", committed - staged);
      this.diagnostics?.("index:startup-publication", published - committed);
      this.diagnostics?.("index:startup-packet", published - started);
      if (historyBudgetMs !== undefined) {
        this.diagnostics?.("index:history-slice-end", published - started, {
          rows: publishedRows,
          budgetUs: Math.round(historyBudgetMs * 1000),
          assemblyUs: Math.round((staged - started) * 1000),
          transactionUs: Math.round((committed - staged) * 1000),
          publicationUs: Math.round((published - committed) * 1000),
        });
      }
    };
    const catalog = (
      entries: readonly SessionMetadata[],
      merge?: Parameters<SessionIndexView["upsertCatalog"]>[1],
      current = () => true,
    ) =>
      this.publishCatalog(
        entries.map(tag),
        merge && ((entry, previous) => tag(merge(entry, previous))),
        (entry) =>
          current() && (!acceptCatalog || acceptCatalog(entry)) &&
          admit(entry) && (!acceptCatalog || acceptCatalog(entry)),
        () => active() && current(),
      );
    const snapshotEntries = () =>
      active()
        ? Object.freeze(this.snapshotEntries().filter(({ id }) => owns(id)))
        : [];
    const writer = this.#historyWriter;
    return {
      ...(writer && {
        admitLive: (witness, current) =>
          this.#admitLive(witness, admission, current, writer),
        admitLivePacket: (witnesses, current) =>
          this.#admitLivePacket(witnesses, admission, current, writer),
        publishAcknowledgedCatalog: (entries, merge, current) =>
          this.#publishWorkerCatalog(
            entries.map(tag),
            merge,
            admission,
            current,
            writer,
            acceptCatalog,
          ),
      }),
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
      applyDigest: (delta, lifetimeInstalled) =>
        allows(delta.id) && owns(delta.id) &&
        this.#acceptScopedDigest(
          delta,
          () => active() && owns(delta.id),
          lifetimeInstalled,
        ),
      publishDigest: (delta, current, lifetimeInstalled) =>
        allows(delta.id) && owns(delta.id) &&
        this.publishDigest(
          delta,
          () => current() && active() && owns(delta.id),
          lifetimeInstalled,
        ),
      upsert,
      upsertMetadata: upsert,
      upsertCatalog: catalog,
      resetMetadata: (entries, current) => catalog(entries, undefined, current),
      remove: (id) => {
        if (claim(id)) this.remove(id);
      },
      reset: (entries) => {
        if (!active()) return;
        const accepted = entries.filter(admit).map(tag);
        // A partial/conflicting inventory is not evidence to evict anything.
        if (accepted.length !== entries.length) {
          return catalog(accepted);
        }
        const current = this.snapshotEntries();
        if (current.every(({ id }) => owns(id))) {
          return this.reset(accepted, () =>
            active() &&
            accepted.every(({ id, parentID }) =>
              owns(id) && (!parentID || owns(parentID))
            ));
        }
        const retained = new Set(accepted.map(({ id }) => id));
        for (const { id } of current) {
          if (owns(id) && !retained.has(id)) this.remove(id);
        }
        return catalog(accepted);
      },
    };
  }

  #acceptScopedDigest(
    delta: DigestIndexDelta,
    current: () => boolean,
    lifetimeInstalled?: (deleted: boolean) => void,
  ): boolean {
    const result = this.publishDigest(delta, current, lifetimeInstalled);
    return typeof result === "boolean" ? result : true;
  }

  async #publishWorkerCatalog(
    entries: readonly SessionMetadata[],
    merge: Parameters<SessionIndexView["upsertCatalog"]>[1],
    admission: SessionAdmission,
    current: () => boolean,
    writer: StartupHistoryPort,
    acceptCatalog?: (entry: SessionMetadata) => boolean,
  ): Promise<void> {
    if (acceptCatalog) entries = entries.filter(acceptCatalog);
    if (!entries.length) return;
    const active = () =>
      admission.active() && current() && this.#historyWriter === writer;
    const before = entries.map(({ id }) => this.snapshotEntry(id));
    const command: StartupHistoryCommand = {
      instance: admission.instanceID,
      firstSeen: Date.now(),
      // Digest data is only supplementary terminal evidence. The merge below
      // determines the published row; do not persist its raw terminal here.
      rows: entries.map(({ id, parentID }) => ({ id, parentID })),
    };
    await publishAcknowledgedStartupHistory(command, {
      owner: writer.owner,
      terminal: writer.terminal,
      write: (command) => writer.write(command, "catchup"),
      active,
      publish: (result) => {
        writer.apply(result, admission.instanceID);
        for (const { id } of result.conflicts) admission.allows(id);
        const admitted = result.accepted.flatMap((i) => {
          const live = this.snapshotEntry(entries[i].id);
          return live?.deleted || !live && before[i] ? [] : [entries[i]];
        });
        return this.publishCatalog(
          admitted,
          merge,
          (entry) =>
            active() && admission.owns(entry.id) &&
            (!entry.parentID || admission.owns(entry.parentID)) &&
            (!acceptCatalog || acceptCatalog(entry)),
          active,
        );
      },
    });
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
  #historyWriter?: StartupHistoryPort;
  #workerHistoryPacket = 0;
  batchAcknowledgedHistory(port: StartupHistoryPort): () => void {
    this.#historyWriter = port;
    return () => {
      if (this.#historyWriter === port) this.#historyWriter = undefined;
    };
  }

  #admitLive(
    witness: NativeIndexWitness,
    admission: SessionAdmission,
    current: () => boolean,
    writer: StartupHistoryPort,
  ): boolean | Promise<boolean> {
    const packet = this.#admitLivePacket([witness], admission, current, writer);
    return typeof packet === "function"
      ? packet(0)
      : packet.then((verdict) => verdict(0));
  }

  #admitLivePacket(
    witnesses: readonly NativeIndexWitness[],
    admission: SessionAdmission,
    current: () => boolean,
    writer: StartupHistoryPort,
  ): NativeIndexVerdict | Promise<NativeIndexVerdict> {
    const active = () =>
      current() && admission.active() && this.#historyWriter === writer;
    const rows: StartupHistoryCommand["rows"][number][] = [];
    const candidates: {
      source: number;
      rank: () => boolean | Promise<boolean>;
    }[] = [];
    for (const [source, witness] of witnesses.entries()) {
      if (!active()) return () => false;
      if (
        !admission.allows(witness.id) ||
        witness.parentID && !admission.allows(witness.parentID)
      ) continue;
      const { directory: _directory, ...ownershipWitness } = witness;
      rows.push(ownershipWitness);
      candidates.push({
        source,
        rank: this.#liveRank(witness, admission, active),
      });
    }
    const verdict = (accepted: readonly number[]): NativeIndexVerdict => {
      const bySource = new Map(accepted.map((index) => {
        const candidate = candidates[index];
        return [candidate.source, candidate.rank] as const;
      }));
      return (source) => bySource.get(source)?.() ?? false;
    };
    const plan = planStartupHistory(
      { instance: admission.instanceID, firstSeen: Date.now(), rows },
      (id) => writer.owner(id),
      (id) => writer.terminal(id),
    );
    if (plan.type === "unchanged") return verdict(plan.value.accepted);
    return writer.write(plan.command, "interactive").then(
      ({ value, timing }) => {
        if (!active()) return () => false;
        for (const { id } of value.conflicts) admission.allows(id);
        if (!active()) return () => false;
        writer.apply(value, admission.instanceID);
        writer.observeCommit?.(timing);
        return verdict(value.accepted);
      },
    );
  }

  #liveRank(
    witness: NativeIndexWitness,
    admission: SessionAdmission,
    active: () => boolean,
  ): () => boolean | Promise<boolean> {
    const { directory, id, parentID } = witness;
    const rank = directory === undefined
      ? undefined
      : this.publicationDependency();
    return () => {
      if (!active()) return false;
      if (directory === undefined || !rank) return true;
      const live = () =>
        active() && rank.current() && admission.owns(id) &&
        (!parentID || admission.owns(parentID));
      if (!live()) return false;
      if (rank.committed(directory)) return true;
      return rank.admit(new Set([directory]), live).then((accepted) =>
        accepted && live() && rank.committed(directory)
      );
    };
  }

  async #publishWorkerHistory(
    rows: readonly SessionMetadata[],
    instance: string,
    active: () => boolean,
    writer: StartupHistoryPort,
    started: number,
    budgetMs: number | undefined,
  ): Promise<number> {
    const historical = budgetMs !== undefined;
    const packet = historical ? ++this.#workerHistoryPacket : 0;
    const snapshots = rows.map((row) => this.snapshotEntry(row.id));
    const command: StartupHistoryCommand = {
      instance,
      firstSeen: Date.now(),
      rows: rows.map((row, index) => ({
        id: row.id,
        parentID: row.parentID,
        terminal: historical && snapshots[index]?.deleted
          ? undefined
          : row.activity?.terminal,
      })),
    };
    const details = (rows: number, assembly: number, publication: number) => ({
      rows,
      packet,
      budgetUs: Math.round((budgetMs ?? 0) * 1000),
      assemblyUs: Math.round(assembly * 1000),
      transactionUs: 0,
      publicationUs: Math.round(publication * 1000),
    });
    const beforePlanning = performance.now() - started;
    let initialSliceOpen = true;
    let delayedPublication = 0;
    let publicationEnd: Promise<void> | undefined;
    const current = () => active() && this.#historyWriter === writer;
    const finishSlice = (
      start: number,
      installationAt?: number,
      published = 0,
      claimedOwners = 0,
      observedFinishes = 0,
    ): number => {
      const end = performance.now();
      const elapsed = end - start;
      if (historical) {
        this.diagnostics?.("index:history-slice-end", elapsed, {
          ...details(
            published,
            (installationAt ?? end) - start,
            installationAt === undefined ? 0 : end - installationAt,
          ),
          claimedOwners,
          observedFinishes,
        });
      }
      return elapsed;
    };
    let elapsed: number;
    try {
      elapsed = await publishAcknowledgedStartupHistory(command, {
        owner: (id) => writer.owner(id),
        terminal: (id) => writer.terminal(id),
        write: (command) =>
          writer.write(command, historical ? "catchup" : "interactive"),
        active: current,
        observeCommit: (timing) => {
          if (historical) {
            this.diagnostics?.("index:history-worker-commit", timing.commitMs, {
              ...details(0, 0, 0),
              workerUs: Math.round(timing.workerMs * 1000),
              commitUs: Math.round(timing.commitMs * 1000),
            });
          }
          writer.observeCommit?.(timing);
        },
        finishPlanning: () => {
          initialSliceOpen = false;
          finishSlice(started);
        },
        publish: (result) => {
          assertServingTurn();
          const sliceStarted = initialSliceOpen ? started : performance.now();
          const separate = !initialSliceOpen;
          initialSliceOpen = false;
          let installationAt: number | undefined;
          let published = 0;
          let delayed = false;
          try {
            if (historical && separate) {
              this.diagnostics?.("index:history-slice-start", 0);
            }
            writer.apply(result, instance);
            const before = new Map<string, IndexEntry | undefined>();
            const admitted = result.accepted.flatMap((i) => {
              const row = rows[i];
              const live = this.snapshotEntry(row.id);
              if (
                (!live && snapshots[i]) ||
                (live?.deleted && (historical || live !== snapshots[i]))
              ) return [];
              before.set(row.id, snapshots[i]);
              return [row];
            });
            const pending = this.publishCatalog(
              admitted,
              (row, metadata) => {
                if (
                  !metadata || this.snapshotEntry(row.id) === before.get(row.id)
                ) {
                  return row;
                }
                // Preserve live overlays across both acknowledgements.
                return {
                  ...metadata,
                  activity: {
                    ...metadata.activity,
                    ...(historical ? enrichHistoricalTerminal : latestTerminal)(
                      metadata.activity,
                      row.activity,
                    ),
                  },
                };
              },
              ({ id, parentID }) => {
                const live = this.snapshotEntry(id);
                return current() && writer.owner(id) === instance &&
                  (!parentID || writer.owner(parentID) === instance) &&
                  (!live?.deleted || (!historical && live === before.get(id)));
              },
              current,
              (publish) => {
                assertServingTurn();
                const installStarted = performance.now();
                if (!delayed) installationAt = installStarted;
                else if (historical) {
                  this.diagnostics?.("index:history-slice-start", 0);
                }
                try {
                  this.publicationPacket(() => published += publish());
                } finally {
                  if (delayed) {
                    // Close after the packet's existing index flush microtask.
                    publicationEnd = Promise.resolve().then(() => {
                      delayedPublication = finishSlice(
                        installStarted,
                        installStarted,
                        published,
                      );
                    });
                  }
                }
              },
            );
            delayed = !!pending;
            return pending;
          } finally {
            const finishPublication = () => {
              finishSlice(
                sliceStarted,
                installationAt,
                published,
                result.claimed.length,
                result.terminals.length,
              );
            };
            if (historical && installationAt !== undefined) {
              publicationEnd = Promise.resolve().then(finishPublication);
            } else if (historical) {
              // Assembly ends in this turn even if rank admission is pending.
              finishPublication();
            }
          }
        },
      });
    } finally {
      if (initialSliceOpen && historical) finishSlice(started);
      if (publicationEnd) await publicationEnd;
    }
    return beforePlanning + elapsed + delayedPublication;
  }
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
  protected override admitCatalog(entries: readonly IndexEntry[]): void {
    for (const listen of this.#catalogAdmission) listen(entries);
  }
  #observers = new Set<
    (entry: IndexEntry, previous?: IndexEntry, delta?: DigestIndexDelta) => void
  >();
  #removals = new Set<(id: string) => void>();
  #directories = new Set<(directories: Iterable<string>) => void>();
  /** Admission runs after identity observation and before socket publication. */
  observeDirectories(
    listener: (directories: Iterable<string>) => void,
  ): () => void {
    this.#directories.add(listener);
    return () => this.#directories.delete(listener);
  }
  /** Explicit evictions are observed at their owner before wire publication. */
  observeRemoval(listener: (id: string) => void): () => void {
    this.#removals.add(listener);
    return () => {
      this.#removals.delete(listener);
    };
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
    if (!delta) this.hierarchy.entry(entry);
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
