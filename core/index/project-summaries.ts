// SPDX-License-Identifier: LGPL-3.0-only
import {
  type IndexMetadata,
  type ProjectSummary,
  type ProjectTopology,
  UNKNOWN_REPOSITORY,
} from "@otk/protocol";
import { SessionSupervision } from "./supervision.ts";
import { EntityStates } from "./entity-states.ts";
import {
  type IdentityChange,
  nativeProjectKey,
  ProjectIdentity,
  seedPreparationBudgetMs,
} from "./project-identity.ts";
import {
  type ProjectMetadata,
  type ProjectSeed,
  runServingTurn,
} from "@otk/harness";
import type { SectionObserver } from "../diagnostics.ts";
import { beginSeedSlice } from "../startup-phases.ts";

type SeedContributor = ProjectSeed & { instance: string };
type InstalledSeed = SeedContributor & { mutationEpoch: number };
type PendingSeedProjection = { changes: IdentityChange[]; dirty: Set<string> };
type Population = { count: number; times: Map<number, number>; last: number };
type Authority = ProjectSummary["authority"];
const mergeAuthority = (values: Iterable<Authority>): Authority => {
  let result: Authority = "unknown";
  for (const value of values) {
    if (value === "current") return value;
    if (value === "stale") result = value;
  }
  return result;
};
const cover = (a: Authority | undefined, b: Authority): Authority =>
  a === "unknown" || b === "unknown"
    ? "unknown"
    : a === "stale" || b === "stale"
    ? "stale"
    : "current";

export const MAX_SLICED_PROJECTION_RETRIES = 2;

/** Allow bounded sliced retries before falling back to one atomic serving turn. */
export function canYieldProjectionRetry(attempt: number): boolean {
  return attempt < MAX_SLICED_PROJECTION_RETRIES;
}

function runProjectProjection<T>(work: Generator<void, T, void>): T {
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

export async function publishProjectSlices<T>(
  work: Generator<void, T, void>,
  current: () => boolean,
  section?: SectionObserver,
): Promise<T | undefined> {
  while (current()) {
    const slice = await runServingTurn(function installProjectSlice() {
      if (!current()) return;
      const end = section &&
        beginSeedSlice(section, "install", seedPreparationBudgetMs);
      const deadline = performance.now() + seedPreparationBudgetMs;
      let processed = 0;
      try {
        for (let rows = 0; rows < 128; rows++) {
          const step = work.next();
          processed++;
          if (step.done) return step;
          if (performance.now() >= deadline) break;
        }
        return "more" as const;
      } finally {
        end?.(processed);
      }
    });
    if (slice !== "more") return slice?.value;
  }
}

/** True when a checkout leaf's topology identity and parent placement did not change. */
export function sameSessionTopology(
  before: ProjectTopology | undefined,
  after: ProjectTopology | undefined,
): boolean {
  if (before === after) return true;
  if (!before || !after) return false;
  return before.canonicalRoot === after.canonicalRoot &&
    before.parentDirectory === after.parentDirectory &&
    before.group === after.group &&
    before.repoID === after.repoID &&
    before.nativeGroup === after.nativeGroup;
}

/** Scalar, keyed project owner. It never reads native APIs, digests or usage. */
export function sameSeedContributor(
  a: SeedContributor | undefined,
  b: SeedContributor,
): boolean {
  if (!a) return false;
  return a.directory === b.directory &&
    a.instance === b.instance &&
    a.hasSessions === b.hasSessions &&
    a.sessionCount === b.sessionCount &&
    a.lastActivity === b.lastActivity &&
    a.authority === b.authority &&
    a.presentation?.id === b.presentation?.id &&
    a.presentation?.name === b.presentation?.name &&
    a.presentation?.color === b.presentation?.color &&
    a.nativeProject?.updated === b.nativeProject?.updated &&
    a.nativeProject?.topology === b.nativeProject?.topology;
}

export class ProjectSummaries {
  readonly values = new Map<string, ProjectSummary>();
  #mutationEpoch = 0;
  #topologyEpoch = 0;
  #sessions = new Map<
    string,
    { entry: IndexMetadata; leaf: string; instance: string }
  >();
  #repoSessions = new Map<string, Set<string>>();
  #projects = new Map<string, Map<string, IndexMetadata>>();
  #residents = new Map<string, Map<string, number>>();
  /** Inventory facts only; attention is read from the entity-state owner. */
  #facts = new Map<string, { time: number }>();
  #totals = new Map<string, Map<string, Population>>();
  #locationForms: Readonly<Record<string, number>> = {};
  #terminalScopes: ReadonlyMap<string, number> = new Map();
  #terminalCounts = new Map<string, number>();
  terminalDependencies(values: ReadonlyMap<string, number>): void {
    this.#mutationEpoch++;
    this.#topologyEpoch++;
    this.#terminalScopes = values;
    const dirty = new Set<string>();
    this.#terminalCounts = runProjectProjection(this.#stageTerminals(dirty));
    this.#flush(dirty);
    this.retain(this.#known);
  }
  *#stageTerminals(
    dirty: Set<string>,
    sliced = true,
  ): Generator<void, Map<string, number>> {
    const next = new Map<string, number>();
    for (const leaf of this.#terminalCounts.keys()) {
      dirty.add(leaf);
      if (sliced) yield;
    }
    for (const [scope, count] of this.#terminalScopes) {
      const leaf = this.leaf(scope);
      next.set(leaf, (next.get(leaf) ?? 0) + count);
      dirty.add(leaf);
      if (sliced) yield;
    }
    return next;
  }
  locationForms(values: Readonly<Record<string, number>>): void {
    this.#mutationEpoch++;
    const affected = new Set([
      ...Object.keys(this.#locationForms),
      ...Object.keys(values),
    ]);
    this.#locationForms = { ...values };
    for (const directory of affected) {
      this.ensure(directory);
      this.#update(directory);
    }
  }
  #authority = new Map<string, Authority>();
  #unknownScopes = new Map<string, Set<string>>();
  #leafAuthority = new Map<string, ReadonlyMap<string, Authority>>();
  #catalog = new Set<string>();
  #known = new Set<string>();
  #retained = new Set<string>();
  #seeds = new Map<string, InstalledSeed>();
  #projectScopes = new Map<string, Set<string>>();
  #metadataEvents = new Map<string, number>();
  #leafSeeds = new Map<
    string,
    Map<string, SeedContributor>
  >();
  // Installed locations can still reflect the previous topology while staging.
  #seedLocations = new Map<string, string>();
  #seeded = new Set<string>();
  #topology = new Map<string, ProjectTopology>();
  #leaves = new Map<string, Set<string>>();
  #direct = new Map<string, ProjectSummary>();
  #taskVersions = new Map<string, number>();
  seedTaskVersions(versions: ReadonlyMap<string, number>): void {
    this.#taskVersions = new Map(versions);
  }
  taskVersion(directory: string, version: number): void {
    if ((this.#taskVersions.get(directory) ?? 0) === version) return;
    if (version > 0) this.#taskVersions.set(directory, version);
    else this.#taskVersions.delete(directory);
    const leaf = this.leaf(directory);
    if (this.#projects.has(leaf)) this.#update(leaf);
    if (leaf !== directory && this.#projects.has(directory)) {
      this.#update(directory);
    }
  }
  #scopesTaskVersion(scopes: readonly string[]): number {
    let total = 0;
    for (const scope of scopes) total += this.#taskVersions.get(scope) ?? 0;
    return total;
  }
  /** Repository and checkout ownership belongs exclusively to ProjectIdentity. */
  leaf(directory: string, repoID?: string, instance?: string): string {
    return this.identity.leaf(directory, repoID, instance);
  }
  /** All repository checkout leaves, including archived population. */
  leaves(directory: string): readonly string[] {
    const leaves = this.#leaves.get(directory);
    if (!leaves?.size) return [this.leaf(directory)];
    return [...leaves];
  }
  /** Checkout leaves currently contributing to the project's attention. */
  activeLeaves(directory: string): readonly string[] {
    const resolved = this.leaf(directory);
    const leaves = this.#leaves.get(resolved);
    if (!leaves?.size) return [resolved];
    return this.states.projectLeaves(resolved, leaves);
  }
  /** Exact native scopes of the contributing leaves. */
  activeScopes(directory: string): readonly string[] {
    const resolved = this.leaf(directory);
    const scopes = new Set<string>([
      resolved,
      ...(this.values.get(resolved)?.scopes ?? []),
    ]);
    for (const leaf of this.activeLeaves(resolved)) {
      scopes.add(leaf);
      for (const scope of this.values.get(leaf)?.scopes ?? []) {
        scopes.add(scope);
      }
    }
    return [...scopes].sort();
  }
  sessionLeaf(entry: IndexMetadata): string {
    return this.leaf(entry.directory, entry.projectID, this.instance(entry.id));
  }
  #seedLeaf(seed: Pick<SeedContributor, "directory" | "instance">): string {
    return this.leaf(seed.directory, undefined, seed.instance);
  }
  directoryAuthority(
    directory: string,
    authority: "current" | "unknown",
    instance: string,
  ): void {
    const scopes = this.#unknownScopes.get(instance) ?? new Set<string>();
    if (authority === "unknown") scopes.add(directory);
    else scopes.delete(directory);
    if (scopes.size) this.#unknownScopes.set(instance, scopes);
    else this.#unknownScopes.delete(instance);
    this.touch(directory);
  }
  context(directory: string): string | undefined {
    return this.#topology.get(directory)?.parentDirectory;
  }
  seed(
    values: readonly ProjectSeed[],
    instance = this.identity.legacyInstance,
  ): readonly IndexMetadata[] {
    this.#mutationEpoch++;
    this.#topologyEpoch++;
    return this.#installSeeds(
      values,
      instance,
      () => this.identity.learn(values, instance),
    );
  }

  #installingSeed?: string;
  // Accepted identity and contributor updates survive cancellation.
  // An interrupted producer leaves their unfinished projection for the next
  // inventory; it must not replay the cancelled producer's remaining inputs.
  #pendingSeedProjection?: PendingSeedProjection;

  /** Scope work to the producer's lifetime. Serialize on the shared identity
   * preparation queue with foreground priority so background evidence batches
   * cannot abort native seed preparation or projection; retry only on a real
   * synchronous external mutation. */
  async seedNative(
    values: readonly ProjectSeed[],
    instance: string,
    current: () => boolean,
    publishHierarchy: (entries: readonly IndexMetadata[]) => void,
    section?: SectionObserver,
  ): Promise<void> {
    await this.identity.serializePreparation(
      "foreground",
      async () => {
        while (current()) {
          const plan = await this.identity.prepareLearn(values, instance, {
            current,
            startSlice: section &&
              (() =>
                beginSeedSlice(section, "prepare", seedPreparationBudgetMs)),
          });
          if (!plan || !this.identity.isPreparedLearnCurrent(plan)) continue;
          const accepted = await runServingTurn(() => {
            if (!current() || !this.identity.isPreparedLearnCurrent(plan)) {
              return;
            }
            const epoch = this.#mutationEpoch;
            const change = this.identity.finishPreparedLearn(plan);
            return { epoch, change };
          });
          if (!accepted) continue;
          await this.#publishNativeSeeds(
            values,
            instance,
            accepted,
            current,
            publishHierarchy,
            section,
          );
          return;
        }
      },
      current,
    );
  }

  async #publishNativeSeeds(
    values: readonly ProjectSeed[],
    instance: string,
    accepted: { epoch: number; change: IdentityChange },
    current: () => boolean,
    publishHierarchy: (entries: readonly IndexMetadata[]) => void,
    section?: SectionObserver,
  ): Promise<void> {
    const pending = this.#pendingSeedProjection ??= {
      changes: [],
      dirty: new Set(),
    };
    pending.changes.push(accepted.change);
    this.#installingSeed = instance;
    const installing = () => this.#installingSeed === instance && current();
    try {
      const affected = await publishProjectSlices(
        this.#installNativeSeedProjection(
          values,
          instance,
          pending,
          accepted.epoch,
        ),
        installing,
        section,
      );
      if (!affected) return;
      for (let attempt = 0;; attempt++) {
        if (!installing()) return;
        if (!canYieldProjectionRetry(attempt)) {
          await runServingTurn(() => {
            if (!installing()) return;
            const entries: IndexMetadata[] = [];
            for (const { id } of affected) {
              const row = this.#sessions.get(id);
              if (row) entries.push(row.entry);
            }
            publishHierarchy(entries);
            this.#pendingSeedProjection = undefined;
          });
          return;
        }
        const hierarchy = await publishProjectSlices(
          this.#seedHierarchy(affected),
          installing,
        );
        if (!hierarchy || !installing()) return;
        const published = await runServingTurn(() => {
          if (!installing() || hierarchy.epoch !== this.#mutationEpoch) {
            return false;
          }
          publishHierarchy(hierarchy.entries);
          this.#pendingSeedProjection = undefined;
          return true;
        });
        if (published) return;
      }
    } finally {
      this.#installingSeed = undefined;
    }
  }

  *#installNativeSeedProjection(
    values: readonly ProjectSeed[],
    instance: string,
    pending: PendingSeedProjection,
    epoch: number,
  ): Generator<void, readonly IndexMetadata[], void> {
    if (pending.changes.length > 1) {
      const repos = new Set<string>(), directories = new Set<string>();
      for (const change of pending.changes) {
        for (const repo of change.repos) {
          repos.add(repo);
          yield;
        }
        for (const directory of change.directories) {
          directories.add(directory);
          yield;
        }
      }
      pending.changes = [{ repos, directories }];
    }
    return yield* this.installAcknowledgedSeeds(
      values,
      instance,
      pending.changes[0],
      pending.dirty,
      true,
      epoch,
    );
  }

  *#seedHierarchy(
    affected: readonly IndexMetadata[],
  ): Generator<void, { epoch: number; entries: IndexMetadata[] }, void> {
    const epoch = this.#mutationEpoch;
    const entries: IndexMetadata[] = [];
    for (const { id } of affected) {
      if (epoch !== this.#mutationEpoch) return { epoch: -1, entries: [] };
      const row = this.#sessions.get(id);
      if (row) entries.push(row.entry);
      yield;
    }
    return { epoch, entries };
  }

  #installSeeds(
    values: readonly ProjectSeed[],
    instance: string,
    learn: () => IdentityChange,
  ): readonly IndexMetadata[] {
    const dirty = new Set<string>();
    return runProjectProjection(
      this.installAcknowledgedSeeds(values, instance, learn(), dirty),
    );
  }

  /** Contribute acknowledged checkouts in bounded turns. Native authority is
   * downstream of the complete projection, not of the SQLite acknowledgement. */
  *installAcknowledgedSeeds(
    values: readonly ProjectSeed[],
    instance: string,
    change: IdentityChange,
    dirty: Set<string>,
    acceptedInventory = true,
    mutationEpoch = this.#mutationEpoch,
  ): Generator<void, readonly IndexMetadata[], void> {
    const topologyChanged = change.repos.size > 0 ||
      change.directories.size > 0;
    const affected = topologyChanged
      ? yield* this.#reconcileSteps(change, dirty)
      : [];
    const firstInstanceSeed = acceptedInventory && !this.#seeded.has(instance);
    if (acceptedInventory) this.#seeded.add(instance);
    for (const value of values) {
      const scope = nativeProjectKey(instance, value.directory);
      const previous = this.#seeds.get(scope);
      // A synchronous seed may have landed after this inventory was accepted.
      if (previous && previous.mutationEpoch > mutationEpoch) {
        yield;
        continue;
      }
      const id = value.presentation?.id;
      // Inventory may have started before a newer metadata event was handled.
      const newer = previous?.presentation?.id === id &&
        previous?.nativeProject &&
        value.nativeProject &&
        previous.nativeProject.topology === value.nativeProject.topology &&
        previous.nativeProject.updated > value.nativeProject.updated;
      const contributor = {
        ...value,
        instance,
        mutationEpoch,
        ...(newer
          ? {
            presentation: previous!.presentation,
            nativeProject: previous!.nativeProject,
          }
          : {}),
        hasSessions: value.hasSessions ?? previous?.hasSessions,
      };
      const changed = firstInstanceSeed ||
        !sameSeedContributor(previous, contributor);
      if (changed) {
        if (previous?.presentation && previous.presentation.id !== id) {
          const key = nativeProjectKey(instance, previous.presentation.id);
          const scopes = this.#projectScopes.get(key);
          scopes?.delete(scope);
          if (!scopes?.size) this.#projectScopes.delete(key);
        }
        if (id) {
          const key = nativeProjectKey(instance, id);
          const scopes = this.#projectScopes.get(key) ?? new Set<string>();
          scopes.add(scope);
          this.#projectScopes.set(key, scopes);
        }
        const previousLeaf = this.#seedLocations.get(scope);
        const leaf = this.#seedLeaf(contributor);
        if (previousLeaf && previousLeaf !== leaf) {
          this.#unindexSeed(scope, previousLeaf);
          dirty.add(previousLeaf);
        }
        this.#seeds.set(scope, contributor);
        this.#indexSeed(this.#leafSeeds, scope, contributor, leaf);
        this.#seedLocations.set(scope, leaf);
        this.#topologyEpoch++;
        dirty.add(leaf);
      }
      yield;
    }
    if (topologyChanged) {
      for (const seed of values) {
        dirty.add(this.#seedLeaf({ ...seed, instance }));
        yield;
      }
    }
    if (dirty.size || change.directories.size) {
      this.admit?.(dirty, change.directories);
    }
    if (dirty.size) yield* this.#flushSteps(dirty);
    // Replacing contributors in the same leaves cannot change retention.
    // Republishing the whole roster here would charge unrelated projects to
    // every native inventory refresh.
    if (topologyChanged) yield* this.#publishRetainedSteps();
    return affected;
  }

  #indexSeed(
    leaves: Map<string, Map<string, SeedContributor>>,
    scope: string,
    seed: SeedContributor,
    directory: string,
  ): void {
    const seeds = leaves.get(directory) ?? new Map();
    seeds.set(scope, seed);
    leaves.set(directory, seeds);
  }
  #unindexSeed(scope: string, leaf: string): void {
    const seeds = this.#leafSeeds.get(leaf);
    seeds?.delete(scope);
    if (!seeds?.size) this.#leafSeeds.delete(leaf);
  }
  /** Replace presentation in place. Identity, population and attention do not change. */
  metadata(
    project: ProjectMetadata,
    source: "event" | "reply",
    instance = this.identity.legacyInstance,
  ): boolean {
    const { presentation, updated, topology } = project;
    const id = nativeProjectKey(instance, presentation.id);
    const scopes = this.#projectScopes.get(id);
    if (!scopes?.size) return false;
    const seeds = [...scopes].map((scope) => this.#seeds.get(scope)!);
    if (seeds.some((seed) => seed.nativeProject?.topology !== topology)) {
      return false;
    }
    this.#mutationEpoch++;
    if (source === "event") {
      this.#metadataEvents.set(
        id,
        Math.max(updated, this.#metadataEvents.get(id) ?? 0),
      );
    }
    const leaves = new Set<string>();
    for (const seed of seeds) {
      const before = seed.nativeProject!.updated;
      if (
        updated < before ||
        (source === "reply" && this.#metadataEvents.get(id) === updated)
      ) continue;
      seed.nativeProject = { updated, topology };
      if (
        seed.presentation?.name === presentation.name &&
        seed.presentation?.color === presentation.color
      ) continue;
      seed.presentation = presentation;
      leaves.add(this.#seedLeaf(seed));
    }
    for (const leaf of leaves) this.#update(leaf);
    return true;
  }
  /** Both native seeds and recorded roots revise the same shared projection. */
  #reconcile(change: IdentityChange, dirty: Set<string>): IndexMetadata[] {
    return runProjectProjection(this.#reconcileSteps(change, dirty));
  }
  *#reconcileSteps(
    change: IdentityChange,
    dirty: Set<string>,
  ): Generator<void, IndexMetadata[], void> {
    const previousTopology = new Map(this.#topology);
    const previousLeaves = new Map<string, Set<string>>();
    for (const [root, leaves] of this.#leaves) {
      previousLeaves.set(root, new Set(leaves));
    }
    for (const directory of change.directories) {
      dirty.add(directory);
      yield;
    }
    yield* this.#installTopologyProjection(dirty);
    for (const [dir, before] of previousTopology) {
      const after = this.#topology.get(dir);
      if (!sameSessionTopology(before, after)) {
        dirty.add(dir);
        if (before.parentDirectory) dirty.add(before.parentDirectory);
        if (after?.parentDirectory) dirty.add(after.parentDirectory);
      }
      yield;
    }
    for (const [dir, after] of this.#topology) {
      if (!previousTopology.has(dir)) {
        dirty.add(dir);
        if (after.parentDirectory) dirty.add(after.parentDirectory);
      }
      yield;
    }
    for (const [root, beforeSet] of previousLeaves) {
      if (root !== UNKNOWN_REPOSITORY) {
        const afterSet = this.#leaves.get(root);
        if (
          !afterSet || afterSet.size !== beforeSet.size ||
          [...beforeSet].some((d) => !afterSet.has(d))
        ) {
          dirty.add(root);
        }
      }
      yield;
    }
    for (const root of this.#leaves.keys()) {
      if (root !== UNKNOWN_REPOSITORY && !previousLeaves.has(root)) {
        dirty.add(root);
      }
      yield;
    }
    const affected = new Set<string>();
    for (const repo of change.repos) {
      for (const id of this.#repoSessions.get(repo) ?? []) {
        affected.add(id);
        yield;
      }
    }
    const entries: IndexMetadata[] = [];
    for (const id of affected) {
      const row = this.#sessions.get(id);
      if (row) {
        const previousLeaf = row.leaf;
        const leaf = this.sessionLeaf(row.entry);
        const leafChanged = leaf !== previousLeaf;
        const topologyChanged = !sameSessionTopology(
          previousTopology.get(previousLeaf),
          this.#topology.get(leaf),
        );
        if (leafChanged) {
          this.#contribute(row.entry, -1, row.leaf, row.instance);
          this.#resident(row.leaf, row.instance, row.entry, -1);
          dirty.add(row.leaf);
          row.leaf = leaf;
          this.states.member(id, leaf);
          this.#resident(leaf, row.instance, row.entry, 1);
          this.#contribute(row.entry, 1, leaf, row.instance);
          dirty.add(leaf);
        }
        if (leafChanged || topologyChanged) {
          entries.push(row.entry);
        }
      }
      yield;
    }
    return entries;
  }

  *#installTopologyProjection(dirty: Set<string>): Generator<void, void, void> {
    for (let attempt = 0;; attempt++) {
      const sliced = canYieldProjectionRetry(attempt);
      const epoch = this.#topologyEpoch;
      const nextTopology = new Map<string, ProjectTopology>();
      for (const topology of this.identity.topologySteps()) {
        if (topology) nextTopology.set(topology.leafDirectory, topology);
        if (sliced) yield;
      }
      const nextSeeds = new Map<string, Map<string, SeedContributor>>();
      const nextLocations = new Map<string, string>();
      for (const [scope, seed] of this.#seeds) {
        const previous = this.#seedLocations.get(scope);
        const leaf = this.#seedLeaf(seed);
        if (previous && previous !== leaf) {
          dirty.add(previous);
          dirty.add(leaf);
        }
        this.#indexSeed(nextSeeds, scope, seed, leaf);
        nextLocations.set(scope, leaf);
        if (sliced) yield;
      }
      const nextLeaves = new Map<string, Set<string>>();
      for (const topology of nextTopology.values()) {
        const leaves = nextLeaves.get(topology.canonicalRoot) ?? new Set();
        leaves.add(topology.leafDirectory);
        nextLeaves.set(topology.canonicalRoot, leaves);
        // An unknown repository is a placement, never a fabricated project row.
        if (
          topology.canonicalRoot !== UNKNOWN_REPOSITORY &&
          !nextTopology.has(topology.canonicalRoot)
        ) {
          nextTopology.set(topology.canonicalRoot, {
            ...topology,
            leafDirectory: topology.canonicalRoot,
            parentDirectory: undefined,
          });
        }
        if (sliced) yield;
      }
      const retained = new Set<string>();
      for (const directory of this.#known) {
        retained.add(this.leaf(directory));
        if (sliced) yield;
      }
      const terminals = yield* this.#stageTerminals(dirty, sliced);
      if (!sliced || epoch === this.#topologyEpoch) {
        this.#topology = nextTopology;
        this.#leafSeeds = nextSeeds;
        this.#seedLocations = nextLocations;
        this.#leaves = nextLeaves;
        this.#retained = retained;
        this.#terminalCounts = terminals;
        return;
      }
      // A synchronous topology/seed producer changed inputs while a slice was
      // suspended. Retry sliced up to MAX_SLICED_PROJECTION_RETRIES, then finish
      // atomically in one turn so live traffic cannot livelock projection.
      yield;
    }
  }
  #flush(dirty: Set<string>): void {
    runProjectProjection(this.#flushSteps(dirty));
  }
  *#flushSteps(dirty: Set<string>): Generator<void, void, void> {
    for (const directory of dirty) {
      const parent =
        (this.#topology.get(directory) ?? this.identity.topology(directory))
          ?.parentDirectory;
      if (parent) dirty.add(parent);
      yield;
    }
    for (const directory of dirty) {
      if (!this.#projects.has(directory)) {
        this.#projects.set(directory, new Map());
      }
      this.#update(directory, false);
      yield;
    }
    for (const directory of dirty) {
      this.#publish(directory);
      yield;
    }
  }
  /** Status and unseen counts belong to this owner; summaries place members. */
  readonly states: EntityStates;
  constructor(
    readonly marks: (id: string) => { seen: number; finish: number },
    readonly publish: (summary: ProjectSummary) => void,
    readonly retire: (directory: string) => void = () => {},
    readonly supervision = new SessionSupervision(),
    readonly identity = new ProjectIdentity(),
    readonly instance: (id: string) => string = () => identity.legacyInstance,
    states?: EntityStates,
    clock?: EntityStates["clock"],
    readonly admit?: (
      directories: Iterable<string>,
      revised?: Iterable<string>,
    ) => void,
  ) {
    // Standalone summaries own a private, unpublished entity-state owner.
    this.states = states ?? new EntityStates(
      supervision,
      {
        getMetadata: (id) => this.#sessions.get(id)?.entry,
        ancestors: () => [],
        descendants: (id) => new Set([id]),
      },
      () => {},
      clock,
    );
  }
  ensure(directory: string): void {
    this.#mutationEpoch++;
    this.#topologyEpoch++;
    this.#known.add(directory);
    directory = this.leaf(directory);
    this.#retained.add(directory);
    if (!this.#projects.has(directory)) {
      this.#projects.set(directory, new Map());
    }
    if (!this.values.has(directory)) this.#update(directory);
  }
  #shouldRetainProject(
    directory: string,
    entries: ReadonlyMap<string, IndexMetadata>,
  ): boolean {
    return !!(
      entries.size ||
      this.#retained.has(directory) ||
      this.#leafSeeds.has(directory) ||
      this.#leaves.has(directory) ||
      this.#locationForms[directory] ||
      this.#terminalCounts.get(directory)
    );
  }

  #retireProject(directory: string): void {
    this.#projects.delete(directory);
    this.#totals.delete(directory);
    this.#leafAuthority.delete(directory);
    this.#direct.delete(directory);
    this.values.delete(directory);
    this.states.drop(directory);
    this.retire(directory);
  }

  #pruneProjects(directories: Iterable<string>): void {
    for (const directory of directories) {
      const entries = this.#projects.get(directory);
      if (entries && !this.#shouldRetainProject(directory, entries)) {
        this.#retireProject(directory);
      }
    }
  }

  #pruneUnretainedProjects(): void {
    for (const [directory, entries] of this.#projects) {
      if (!this.#shouldRetainProject(directory, entries)) {
        this.#retireProject(directory);
      }
    }
  }

  evidence(change: IdentityChange): readonly IndexMetadata[] {
    if (!change.directories.size) return [];
    this.#mutationEpoch++;
    if (change.availabilityOnly) {
      const dirty = new Set<string>();
      for (const directory of change.directories) {
        if (
          this.#projects.has(directory) ||
          this.#topology.has(directory) ||
          this.#leaves.has(directory) ||
          this.#leafSeeds.has(directory) ||
          this.#retained.has(directory) ||
          this.identity.topology(directory) !== undefined
        ) {
          dirty.add(directory);
        }
      }
      if (change.orderRelevant?.size) {
        this.admit?.([], change.orderRelevant);
      }
      if (dirty.size) {
        this.#flush(dirty);
        this.#pruneProjects(dirty);
      }
      return [];
    }
    this.#topologyEpoch++;
    const previousRetained = this.#retained;
    const dirty = new Set(change.directories);
    const affected = this.#reconcile(change, dirty);
    this.admit?.([], change.directories);
    for (const directory of previousRetained) {
      if (!this.#retained.has(directory)) dirty.add(directory);
    }
    for (const directory of this.#retained) {
      if (!previousRetained.has(directory) || !this.#projects.has(directory)) {
        dirty.add(directory);
      }
    }
    this.#flush(dirty);
    this.#pruneUnretainedProjects();
    return affected;
  }
  retain(directories: Iterable<string>): void {
    this.#mutationEpoch++;
    this.#topologyEpoch++;
    const known = new Set<string>(), retained = new Set<string>();
    for (const directory of directories) {
      known.add(directory);
      retained.add(this.leaf(directory));
    }
    this.#known = known;
    this.#retained = retained;
    runProjectProjection(this.#publishRetainedSteps());
  }
  *#publishRetainedSteps(): Generator<void, void, void> {
    for (const directory of this.#known) {
      // A paused pass may still be iterating a roster that retain replaced.
      if (this.#known.has(directory)) this.ensure(directory);
      yield;
    }
    for (const [directory, entries] of this.#projects) {
      yield;
      if (this.#shouldRetainProject(directory, entries)) {
        this.#publish(directory);
        continue;
      }
      this.#retireProject(directory);
    }
  }
  refreshInstance(instance: string): void {
    const directories = new Set<string>();
    this.states.publicationPacket(() => {
      for (const row of this.#sessions.values()) {
        if (row.instance !== instance) continue;
        const marks = this.marks(row.entry.id);
        this.states.session(row.entry, marks.seen, marks.finish);
        directories.add(row.leaf);
      }
      for (const [scope, seed] of this.#seeds) {
        if (seed.instance === instance) {
          const leaf = this.#seedLocations.get(scope);
          if (leaf) directories.add(leaf);
        }
      }
      for (const directory of directories) {
        if (this.#projects.has(directory)) this.#update(directory);
      }
    });
  }
  authority(
    value: ProjectSummary["authority"],
    instance = this.identity.legacyInstance,
  ): void {
    this.#authority.set(instance, value);
    this.supervision.freshness(value !== "stale", instance);
    if (value !== "stale") this.#catalog.add(instance);
    this.states.publicationPacket(() => {
      for (const row of this.#sessions.values()) {
        if (row.instance === instance) {
          const marks = this.marks(row.entry.id);
          this.states.session(row.entry, marks.seen, marks.finish);
        }
      }
      for (const directory of this.#projects.keys()) this.#update(directory);
    });
  }
  evictInstance(instance: string): void {
    this.#mutationEpoch++;
    this.#topologyEpoch++;
    if (this.#installingSeed === instance) this.#installingSeed = undefined;
    this.#authority.delete(instance);
    this.#unknownScopes.delete(instance);
    this.#catalog.delete(instance);
    this.#seeded.delete(instance);
    this.supervision.forgetInstance(instance);
    const dirty = new Set<string>();
    for (const [scope, seed] of this.#seeds) {
      if (seed.instance !== instance) continue;
      this.#seeds.delete(scope);
      const leaf = this.#seedLocations.get(scope)!;
      this.#unindexSeed(scope, leaf);
      this.#seedLocations.delete(scope);
      dirty.add(leaf);
      if (!seed.presentation) continue;
      const key = nativeProjectKey(instance, seed.presentation.id);
      const scopes = this.#projectScopes.get(key);
      scopes?.delete(scope);
      if (!scopes?.size) {
        this.#projectScopes.delete(key);
        this.#metadataEvents.delete(key);
      }
    }
    this.#flush(dirty);
    this.retain(this.#known);
  }
  entry(
    entry: IndexMetadata,
    acknowledged?: IdentityChange,
  ): readonly IndexMetadata[] {
    const before = this.#sessions.get(entry.id);
    const instance = this.instance(entry.id);
    if (
      before?.instance === instance &&
      JSON.stringify(before.entry) === JSON.stringify(entry)
    ) return [];
    this.#mutationEpoch++;
    const change = acknowledged ?? this.identity.remember(
      entry.directory,
      entry.projectID,
      entry.checkoutRoot,
      instance,
    );
    if (change.repos.size || change.directories.size) this.#topologyEpoch++;
    if (before) {
      this.#repoSessions.get(
        nativeProjectKey(before.instance, before.entry.projectID),
      )?.delete(entry.id);
      this.#contribute(before.entry, -1, before.leaf, before.instance);
      this.#resident(before.leaf, before.instance, before.entry, -1);
    }
    const directory = this.sessionLeaf(entry);
    this.#sessions.set(entry.id, { entry, leaf: directory, instance });
    this.states.member(entry.id, directory);
    const key = nativeProjectKey(instance, entry.projectID);
    const repo = this.#repoSessions.get(key) ?? new Set();
    repo.add(entry.id);
    this.#repoSessions.set(key, repo);
    this.#resident(directory, instance, entry, 1);
    this.#contribute(entry, 1, directory, instance);
    const dirty = new Set([directory, ...before ? [before.leaf] : []]);
    const affected = change.repos.size ? this.#reconcile(change, dirty) : [];
    if (change.directories.size) this.admit?.([], change.directories);
    this.#flush(dirty);
    if (change.repos.size) this.retain(this.#known);
    return affected;
  }
  remove(id: string): void {
    const before = this.#sessions.get(id);
    if (!before) return;
    this.#mutationEpoch++;
    this.#contribute(before.entry, -1, before.leaf, before.instance);
    this.#sessions.delete(id);
    this.states.member(id);
    this.states.remove(id);
    this.#repoSessions.get(
      nativeProjectKey(before.instance, before.entry.projectID),
    )?.delete(id);
    const directory = before.leaf;
    this.#resident(directory, before.instance, before.entry, -1);
    this.#update(directory);
    this.retain(this.#known);
  }
  mark(id: string): void {
    const row = this.#sessions.get(id);
    if (row) {
      this.#contribute(row.entry, -1, row.leaf, row.instance);
      this.#contribute(row.entry, 1, row.leaf, row.instance);
      this.#update(row.leaf);
    }
  }
  /** The entity owner already projected the latest row; refresh its rollups. */
  attentionChanged(id: string): void {
    const row = this.#sessions.get(id);
    if (row) this.#update(row.leaf);
  }
  restoredFinish(id: string, leaf?: string, finishedAt?: number): void {
    this.restoreFinishes([[id, leaf, finishedAt]]);
  }
  restoreFinishes(
    placements: Iterable<readonly [string, string?, number?]>,
  ): void {
    const leaves = new Set<string>();
    this.states.publicationPacket(() => {
      for (const [id, leaf, finishedAt] of placements) {
        for (
          const changed of this.states.restoredFinish(id, leaf, finishedAt)
        ) {
          leaves.add(changed);
        }
      }
      for (const changed of leaves) {
        this.ensure(changed);
        this.#update(changed);
      }
    });
  }
  /** Latest positive native/index activity timestamp across a project's leaves. */
  lastActivity(leaves: readonly string[]): number | undefined {
    let latest = 0;
    for (const leaf of leaves) {
      const value = this.#direct.get(leaf)?.lastActivity;
      if (typeof value === "number" && value > latest) latest = value;
    }
    return latest > 0 ? latest : undefined;
  }
  /** Instances currently contributing seeds or resident sessions to these leaves,
   * or the default instance when none have arrived yet. */
  contributors(leaves: readonly string[]): string[] {
    const owners = new Set<string>();
    for (const leaf of leaves) {
      for (const seed of this.#leafSeeds.get(leaf)?.values() ?? []) {
        owners.add(seed.instance);
      }
      for (const instance of this.#residents.get(leaf)?.keys() ?? []) {
        owners.add(instance);
      }
    }
    if (!owners.size) owners.add(this.identity.legacyInstance);
    return [...owners];
  }
  /** True when this instance currently has stale authority. */
  isInstanceStale(instance: string): boolean {
    return this.#authority.get(instance) === "stale";
  }
  /** True when any contributing instance for these leaves currently has stale authority. */
  isStale(leaves: readonly string[]): boolean {
    return this.contributors(leaves).some((id) => this.isInstanceStale(id));
  }
  /** Session IDs currently resident in the index for these checkout leaves. */
  *residentSessionIDs(leaves: readonly string[]): Iterable<string> {
    for (const leaf of leaves) {
      const entries = this.#projects.get(leaf);
      if (entries) yield* entries.keys();
    }
  }
  /** Re-read one directory's attention from the owner. */
  touch(directory: string): void {
    const leaf = this.leaf(directory);
    if (this.#projects.has(leaf)) this.#update(leaf);
  }
  refresh(): void {
    for (const row of this.#sessions.values()) {
      this.#contribute(row.entry, -1, row.leaf, row.instance);
      this.#contribute(row.entry, 1, row.leaf, row.instance);
    }
    for (const directory of this.#projects.keys()) this.#update(directory);
  }
  #resident(
    leaf: string,
    instance: string,
    entry: IndexMetadata,
    sign: 1 | -1,
  ): void {
    const rows = this.#projects.get(leaf) ?? new Map();
    const owners = this.#residents.get(leaf) ?? new Map<string, number>();
    const count = (owners.get(instance) ?? 0) + sign;
    if (count) owners.set(instance, count);
    else owners.delete(instance);
    if (owners.size) this.#residents.set(leaf, owners);
    else this.#residents.delete(leaf);
    if (sign > 0) rows.set(entry.id, entry);
    else rows.delete(entry.id);
    this.#projects.set(leaf, rows);
  }
  #contribute(
    entry: IndexMetadata,
    sign: 1 | -1,
    directory: string,
    instance: string,
  ): void {
    if (sign > 0) {
      // The owner interprets the session once; this summary reads its state.
      const marks = this.marks(entry.id);
      this.states.session(entry, marks.seen, marks.finish);
    }
    if (entry.deleted) return;
    const contributors = this.#totals.get(directory) ??
      new Map<string, Population>();
    let totals = contributors.get(instance);
    if (!totals) {
      totals = { count: 0, times: new Map(), last: 0 };
      contributors.set(instance, totals);
      this.#totals.set(directory, contributors);
    }
    const fact = sign === -1
      ? this.#facts.get(entry.id)!
      : { time: entry.timeUpdated };
    if (!fact) return;
    totals.count += sign;
    const count = (totals.times.get(fact.time) ?? 0) + sign;
    if (count) totals.times.set(fact.time, count);
    else totals.times.delete(fact.time);
    if (sign > 0) {
      totals.last = Math.max(totals.last, fact.time);
      this.#facts.set(entry.id, fact);
    } else {
      if (fact.time === totals.last && !count) {
        totals.last = 0;
        for (const time of totals.times.keys()) {
          totals.last = Math.max(totals.last, time);
        }
      }
      this.#facts.delete(entry.id);
      if (!totals.count) contributors.delete(instance);
      if (!contributors.size) this.#totals.delete(directory);
    }
  }
  #population(
    directory: string,
    instance: string,
    seeds: readonly SeedContributor[],
  ) {
    const totals = this.#totals.get(directory)?.get(instance);
    const count = totals?.count ?? 0, last = totals?.last ?? 0;
    const known = this.#catalog.has(instance) && !this.#seeded.has(instance);
    if (!seeds.length) {
      return {
        hasSessions: count > 0,
        sessionCount: known ? count : null,
        lastActivity: known ? last : null,
      };
    }
    const knownLast = seeds.every((s) =>
      s.lastActivity !== null || s.hasSessions === false
    );
    return {
      hasSessions: count > 0 || seeds.some((s) => s.hasSessions === true)
        ? true
        : seeds.every((s) => s.hasSessions === false)
        ? false
        : undefined,
      sessionCount: seeds.every((s) => s.sessionCount !== null)
        ? seeds.reduce((n, s) => n + s.sessionCount!, 0)
        : null,
      lastActivity: knownLast || last
        ? Math.max(
          last,
          ...(knownLast ? seeds.map((s) => s.lastActivity ?? 0) : []),
        )
        : null,
    };
  }
  #update(directory: string, publish = true): void {
    const topology = this.identity.topology(directory);
    if (topology) {
      this.#topology.set(directory, topology);
      const leaves = this.#leaves.get(topology.canonicalRoot) ??
        new Set<string>();
      leaves.add(directory);
      this.#leaves.set(topology.canonicalRoot, leaves);
      if (
        topology.parentDirectory && !this.#projects.has(topology.canonicalRoot)
      ) {
        this.#topology.set(topology.canonicalRoot, {
          ...topology,
          leafDirectory: topology.canonicalRoot,
          parentDirectory: undefined,
        });
        this.#projects.set(topology.canonicalRoot, new Map());
        this.#update(topology.canonicalRoot, publish);
      }
    }
    const entries = this.#projects.get(directory)!;
    const previous = this.#leafAuthority.get(directory);
    const locationForms = this.#locationForms[directory] ?? 0;
    const checkout = this.states.checkout(
      directory,
      locationForms,
      this.#terminalCounts.get(directory),
    );
    const unseen = checkout.counts.unseen;
    const status = checkout.state;
    const seeds = [...this.#leafSeeds.get(directory)?.values() ?? []];
    const contributors = new Set(seeds.map((seed) => seed.instance));
    const resident = this.#residents.get(directory);
    for (const instance of resident?.keys() ?? []) contributors.add(instance);
    if (!contributors.size) contributors.add(this.identity.legacyInstance);
    const authorityFacts = new Map<string, Authority>();
    for (const instance of contributors) {
      const state = this.#authority.get(instance) ?? "unknown";
      const uncertainty = this.#unknownScopes.get(instance);
      if (
        uncertainty?.has(directory) || seeds.some(function unknown(seed) {
          return seed.instance === instance && uncertainty?.has(seed.directory);
        })
      ) {
        authorityFacts.set(instance, "unknown");
      } else if (state === "stale") {
        authorityFacts.set(
          instance,
          previous?.get(instance) === "unknown" ? "unknown" : "stale",
        );
      } else {
        authorityFacts.set(
          instance,
          locationForms || resident?.has(instance) ? "current" : state,
        );
      }
    }
    this.#leafAuthority.set(directory, authorityFacts);
    const authority = mergeAuthority(authorityFacts.values());
    const knownCount = [...contributors].some((instance) =>
      this.#catalog.has(instance)
    );
    const populations = [...contributors].map((instance) =>
      this.#population(
        directory,
        instance,
        seeds.filter((seed) => seed.instance === instance),
      )
    );
    const scopes = this.#topology.has(directory) ||
        this.identity.memberships(directory).length
      ? [
        ...new Set([
          directory,
          ...seeds.map((s) => s.directory),
          ...[...entries.values()].map((e) => e.directory),
        ]),
      ].sort()
      : undefined;
    const summary: ProjectSummary = {
      directory,
      ...(seeds.length &&
          seeds.every((seed) =>
            seed.instance === seeds[0].instance &&
            seed.presentation?.id === seeds[0].presentation?.id
          ) &&
          seeds[0].presentation
        ? { presentation: seeds[0].presentation }
        : {}),
      ...(this.identity.availability(directory)
        ? {
          availability: this.identity.availability(directory),
          archived: this.identity.archived(directory),
          memberships: this.identity.memberships(directory),
        }
        : {}),
      ...(locationForms ? { locationForms } : {}),
      ...(checkout.dependencies ? { dependencies: checkout.dependencies } : {}),
      hasSessions: populations.some((fact) => fact.hasSessions === true)
        ? true
        : populations.every((fact) => fact.hasSessions === false)
        ? false
        : undefined,
      status,
      sessionCount: populations.every((fact) => fact.sessionCount !== null)
        ? populations.reduce((count, fact) => count + fact.sessionCount!, 0)
        : null,
      unseenCount: seeds.length || knownCount ? unseen : null,
      lastActivity: populations.every((fact) => fact.lastActivity !== null)
        ? Math.max(...populations.map((fact) => fact.lastActivity!))
        : null,
      authority,
      taskVersion: this.#scopesTaskVersion(scopes ?? [directory]),
      ...(scopes
        ? {
          topology: this.#topology.get(directory),
          scopes,
        }
        : {}),
    };
    this.#direct.set(directory, summary);
    this.states.placement(summary);
    if (!publish) return;
    this.#publish(directory);
    const parent = summary.topology?.parentDirectory;
    if (parent) this.#publish(parent);
  }
  #publish(directory: string): void {
    const direct = this.#direct.get(directory);
    if (!direct) return;
    const leaves = this.#leaves.get(directory);
    const summaries = leaves &&
      [...leaves].map((leaf) => this.#direct.get(leaf)).filter((
        s,
      ): s is ProjectSummary => !!s);
    const project = this.states.project(
      directory,
      summaries?.length ? summaries.map((s) => s.directory) : [directory],
    );
    const coverage = new Map<string, Authority>();
    for (const summary of summaries ?? []) {
      for (
        const [instance, value] of this.#leafAuthority.get(summary.directory) ??
          []
      ) {
        coverage.set(instance, cover(coverage.get(instance), value));
      }
    }
    const summary: ProjectSummary = summaries?.length
      ? {
        ...direct,
        direct,
        ...(project.dependencies ? { dependencies: project.dependencies } : {}),
        ...(summaries.some((s) => s.locationForms)
          ? {
            locationForms: summaries.reduce(
              (n, s) => n + (s.locationForms ?? 0),
              0,
            ),
          }
          : {}),
        hasSessions: summaries.some((s) => s.hasSessions === true)
          ? true
          : summaries.every((s) => s.hasSessions === false)
          ? false
          : undefined,
        sessionCount: summaries.every((s) => s.sessionCount !== null)
          ? summaries.reduce((n, s) => n + s.sessionCount!, 0)
          : null,
        unseenCount: summaries.every((s) => s.unseenCount !== null)
          ? project.counts.unseen
          : null,
        lastActivity: summaries.every((s) => s.lastActivity !== null)
          ? Math.max(...summaries.map((s) => s.lastActivity!))
          : null,
        status: project.state,
        authority: mergeAuthority(coverage.values()),
        taskVersion: this.#scopesTaskVersion([
          ...new Set(summaries.flatMap((s) => s.scopes ?? [s.directory])),
        ]),
      }
      : direct;
    // Inventory topology is retained independently of row materialization.
    // Empty untracked checkouts are not fabricated projects on the wire.
    if (
      this.#seeded.size && summary.hasSessions === false &&
      !summary.locationForms &&
      !summary.dependencies &&
      !this.#retained.has(directory) &&
      !this.#projects.get(directory)?.size
    ) {
      if (this.values.delete(directory)) {
        this.states.drop(directory);
        this.retire(directory);
      }
      return;
    }
    if (
      JSON.stringify(summary) === JSON.stringify(this.values.get(directory))
    ) return;
    if (!this.values.has(directory)) this.admit?.([directory]);
    this.values.set(directory, summary);
    this.publish(summary);
  }
}
