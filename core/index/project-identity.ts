// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  type ProjectEvidence,
  type ProjectEvidenceRequest,
  type ProjectIdentityFact,
  type ProjectSeed,
  runServingTurn,
} from "@otk/harness";
import { basename, dirname, join } from "@std/path";
import {
  type ProjectTopology,
  remoteProjectGroup,
  UNKNOWN_REPOSITORY,
} from "@otk/protocol";
import type {
  CheckoutAuthority,
  CheckoutRecord,
  CheckoutRemote,
  CheckoutRemoteAnchor,
} from "@otk/store";

const key = (r: Pick<CheckoutRecord, "source" | "repoID" | "scope">) =>
  JSON.stringify([r.source, r.repoID, r.scope]);
const within = (directory: string, root: string) =>
  directory === root ||
  directory.startsWith(root.endsWith("/") ? root : root + "/");

/** Find every roster directory in the same parent folder whose basename is a
 * dot-separated prefix of `directory`'s basename in O(dots) time. */
export function dotPrefixRosterCandidates(
  directory: string,
  rosterSet: ReadonlySet<string>,
): string[] {
  const dir = dirname(directory);
  const base = basename(directory);
  const matches: string[] = [];
  for (
    let i = base.indexOf(".", 1);
    i !== -1;
    i = base.indexOf(".", i + 1)
  ) {
    const candidate = join(dir, base.slice(0, i));
    if (rosterSet.has(candidate)) matches.push(candidate);
  }
  return matches;
}

export interface IdentityChange {
  repos: ReadonlySet<string>;
  directories: ReadonlySet<string>;
  /** True when only checkout availability/inventory changed (no leaf,
   * canonicalRoot, kind, repository, remote, group, anchor or successor change). */
  availabilityOnly?: boolean;
  /** Directories that transitioned to "present" while carrying a remote entry,
   * so ProjectOrder separation checks may newly apply. */
  orderRelevant?: ReadonlySet<string>;
}
const unchanged = (): IdentityChange => ({
  repos: new Set(),
  directories: new Set(),
});
export interface IdentityRecord extends CheckoutRecord {
  /** Live coverage cannot survive restart as authority for absence. */
  inventory: "current" | "unknown";
}

/** Direct field comparison for identity records without JSON serialization. */
export function sameIdentityRecord(
  a: IdentityRecord | undefined,
  b: IdentityRecord,
): boolean {
  if (a === b) return true;
  if (!a) return false;
  return a.source === b.source &&
    a.repoID === b.repoID &&
    a.scope === b.scope &&
    a.canonicalRoot === b.canonicalRoot &&
    a.leafDirectory === b.leafDirectory &&
    a.kind === b.kind &&
    a.availability === b.availability &&
    a.proven === b.proven &&
    a.repository === b.repository &&
    a.inventory === b.inventory;
}

/** True iff `before` exists and only `availability` and/or `inventory` may differ. */
export function isAvailabilityOnlyRecordChange(
  before: IdentityRecord | undefined,
  next: IdentityRecord,
): boolean {
  if (!before) return false;
  return before.source === next.source &&
    before.repoID === next.repoID &&
    before.scope === next.scope &&
    before.canonicalRoot === next.canonicalRoot &&
    before.leafDirectory === next.leafDirectory &&
    before.proven === next.proven &&
    before.kind === next.kind &&
    before.repository === next.repository;
}

/** True when a root leaf's availability/inventory change could alter remote group anchor selection. */
export function affectsRemoteGroupAnchor(
  before: IdentityRecord | undefined,
  next: IdentityRecord,
  remotes: ReadonlyMap<string, CheckoutRemote>,
): boolean {
  return next.repository !== undefined &&
    next.leafDirectory === next.repository &&
    !!remotes.get(next.repository)?.remote &&
    (before?.availability !== next.availability ||
      before?.inventory !== next.inventory);
}

/** Preserve persisted present/removed availability when saving an unknown-inventory record. */
export function durableRecordForSave(
  row: CheckoutRecord,
  persistedAvailability: CheckoutRecord["availability"] | undefined,
  liveInventory: "current" | "unknown",
): CheckoutRecord {
  if (
    liveInventory === "unknown" &&
    row.availability === "unknown" &&
    persistedAvailability !== undefined &&
    persistedAvailability !== "unknown"
  ) {
    return { ...row, availability: persistedAvailability };
  }
  return row;
}

/** True when committing `next` requires writing a durable checkout_history row. */
export function needsDurableRecordSave(
  before: IdentityRecord | undefined,
  next: IdentityRecord,
  persistedAvailability: CheckoutRecord["availability"] | undefined,
): boolean {
  if (!isAvailabilityOnlyRecordChange(before, next)) return true;
  const durable = durableRecordForSave(
    next,
    persistedAvailability,
    next.inventory,
  );
  return persistedAvailability !== durable.availability;
}
export const nativeProjectKey = (instance: string, id: string): string =>
  JSON.stringify([instance, id]);
const instanceSourcePrefix = "instance:";
const gitSource = "otk:git-checkout";
const gitID = (directory: string) => `git:${directory}`;
type RemoteGroup = {
  key: string;
  anchor: string;
  members: ReadonlySet<string>;
};
const pathOrder = (a: string, b: string) =>
  a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
function availability(
  record: Pick<CheckoutRecord, "leafDirectory" | "kind" | "proven">,
  inventory: ReadonlyMap<string, CheckoutRecord["kind"]> | undefined,
): CheckoutRecord["availability"] {
  if (inventory === undefined || !record.proven) return "unknown";
  if (inventory.has(record.leafDirectory)) return "present";
  return record.kind === "worktree" ? "removed" : "unknown";
}

type PreparationPhase =
  | "snapshot"
  | "authority"
  | "native-facts"
  | "git-evidence"
  | "changed-records"
  | "projection";
type Preparation<T> = Generator<PreparationPhase, T, void>;
const preparationRows = 128;
export const seedPreparationBudgetMs = 4;

export type IdentityPreparationPriority = "foreground" | "background";

type PreparationQueueEntry = {
  readonly run: () => Promise<void> | void;
};

/** Pick the next queued preparation task, always preferring foreground over
 * background while preserving FIFO order within each lane. */
export function dequeuePreparationEntry<T>(
  foreground: T[],
  background: T[],
): T | undefined {
  if (foreground.length > 0) return foreground.shift();
  if (background.length > 0) return background.shift();
  return undefined;
}

/** Exclusive priority-ordered async queue for multi-turn identity preparations
 * and commits. Foreground work (native seeds) runs ahead of queued background
 * work (Git evidence batches) without overlapping `#generation` mutations. */
export class IdentityPreparationQueue {
  #foreground: PreparationQueueEntry[] = [];
  #background: PreparationQueueEntry[] = [];
  #scheduled = false;
  #active = false;

  get active(): boolean {
    return this.#active;
  }

  get pendingForeground(): number {
    return this.#foreground.length;
  }

  get pendingBackground(): number {
    return this.#background.length;
  }

  enqueue<T>(
    priority: IdentityPreparationPriority,
    work: () => Promise<T>,
    current?: () => boolean,
  ): Promise<T | undefined> {
    if (current) {
      try {
        if (!current()) return Promise.resolve(undefined);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    const { promise, resolve, reject } = Promise.withResolvers<T | undefined>();
    const entry: PreparationQueueEntry = {
      run: () => {
        try {
          if (current && !current()) {
            resolve(undefined);
            return;
          }
          return work().then(
            (value) => resolve(value),
            (error) => reject(error),
          );
        } catch (error) {
          reject(error);
          return;
        }
      },
    };
    if (priority === "foreground") {
      this.#foreground.push(entry);
    } else {
      this.#background.push(entry);
    }
    this.#schedule();
    return promise;
  }

  #schedule(): void {
    if (this.#scheduled || this.#active) return;
    this.#scheduled = true;
    void Promise.resolve().then(() => this.#drain());
  }

  async #drain(): Promise<void> {
    this.#scheduled = false;
    if (this.#active) return;
    this.#active = true;
    try {
      for (;;) {
        const entry = dequeuePreparationEntry(
          this.#foreground,
          this.#background,
        );
        if (!entry) break;
        const pending = entry.run();
        if (pending) await pending;
      }
    } finally {
      this.#active = false;
      if (this.#foreground.length > 0 || this.#background.length > 0) {
        this.#schedule();
      }
    }
  }
}

export type PreparedProjectTopology = Pick<
  ProjectIdentity,
  | "leaf"
  | "topology"
  | "retired"
  | "grouped"
  | "successor"
  | "separates"
  | "compatibleRemote"
>;

export type ProjectRankEvidence = {
  readonly directory: string;
  readonly topology?: Pick<
    ProjectTopology,
    "canonicalRoot" | "nativeGroup" | "repoID"
  >;
  readonly grouped: boolean;
  readonly successor?: string;
  readonly retired: boolean;
  readonly present: boolean;
  readonly remote?: string | null;
};
function finishPreparation<T>(work: Preparation<T>): T {
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

const learnPlan = Symbol("project identity learn plan");
export interface PreparedProjectIdentityLearn {
  readonly [learnPlan]: true;
}
type IdentityIndex = Map<string, IdentityRecord[]>;
type Acceptance = {
  generation: number;
  records: Map<string, IdentityRecord>;
  sources: Set<string>;
  current: Map<string, ReadonlySet<string>>;
  authoritative: boolean;
  remotes: Map<string, CheckoutRemote>;
  groups: Map<string, RemoteGroup>;
  anchors: Map<string, string>;
  activeAnchors: Map<string, string>;
  departures: Map<string, string>;
  successors: Map<string, string>;
  index: { scopes: IdentityIndex; leaves: IdentityIndex };
  witnesses: Map<string, string | null>;
  patchRecords?: ReadonlyMap<string, IdentityRecord>;
  preserveRepoInventories?: boolean;
  durableSave: boolean;
  change: IdentityChange;
  save: Parameters<NonNullable<ProjectIdentity["history"]>["save"]>;
  repoInventories?: Map<
    string,
    { canonicalRoot: string; inventory: InventoryRows | undefined }
  >;
};
type LearnCandidate = {
  generation: number;
  acceptance: Acceptance | undefined;
};

function append<K, V>(index: Map<K, V[]>, key: K, row: V): void {
  const rows = index.get(key);
  if (rows) rows.push(row);
  else index.set(key, [row]);
}

type InventoryRows = NonNullable<ProjectIdentityFact["inventory"]>;

/** Structural equality check for two inventory lists without allocating a Map. */
export function sameInventoryRows(
  a: InventoryRows,
  b: InventoryRows,
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].directory !== b[i].directory || a[i].kind !== b[i].kind) {
      return false;
    }
  }
  return true;
}

/** Longest matching root for a directory in O(path depth + historicalRoots). */
export function longestMatchingRoot(
  directory: string,
  exactOnly: boolean,
  inventory: ReadonlyMap<string, CheckoutRecord["kind"]> | undefined,
  provenRoots: ReadonlySet<string>,
  historicalRoots: readonly string[] | undefined,
  canonicalRoot: string,
): string | undefined {
  let longest: string | undefined;
  const consider = (root: string) => {
    if (
      (longest === undefined || root.length > longest.length) &&
      (exactOnly ? root === directory : within(directory, root))
    ) {
      longest = root;
    }
  };
  if (exactOnly) {
    if (inventory?.has(directory)) consider(directory);
    if (provenRoots.has(directory)) consider(directory);
  } else {
    const checkPrefix = (prefix: string) => {
      if (inventory?.has(prefix)) consider(prefix);
      if (provenRoots.has(prefix)) consider(prefix);
    };
    checkPrefix(directory);
    for (let i = directory.length - 1; i >= 0; i--) {
      if (directory[i] === "/") {
        checkPrefix(directory.slice(0, i + 1));
        checkPrefix(directory.slice(0, i));
      }
    }
  }
  for (const root of historicalRoots ?? []) consider(root);
  if (canonicalRoot) consider(canonicalRoot);
  return longest;
}

function hasAcceptanceEffect(
  candidate: Acceptance,
  current: {
    authoritative: boolean;
    sources: ReadonlySet<string>;
  },
): boolean {
  const { repos, directories } = candidate.change;
  if (repos.size > 0 || directories.size > 0) return true;
  if (candidate.durableSave) return true;
  if (candidate.authoritative !== current.authoritative) return true;
  if (candidate.sources.size !== current.sources.size) return true;
  for (const source of candidate.sources) {
    if (!current.sources.has(source)) return true;
  }
  return false;
}

type RepoBatchState = {
  same: string[];
  canonicalRoot: string;
  hasInventory: boolean;
  inventory: ReadonlyMap<string, CheckoutRecord["kind"]> | undefined;
  lastRawInventory: InventoryRows | undefined;
  leafKinds: Map<
    string,
    { k: string; kind: CheckoutRecord["kind"]; seq: number; locked: boolean }
  >;
  inventoryKinds: Map<string, { kind: CheckoutRecord["kind"]; seq: number }>;
  provenRoots: Set<string>;
  seq: number;
  recordSeq: Map<string, number>;
  dirty: boolean;
};

function* sameSet(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
  phase: PreparationPhase,
): Preparation<boolean> {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const value of a) {
    yield phase;
    if (!b.has(value)) return false;
  }
  return true;
}

/** Sole owner of native repository membership and historical checkout boundaries. */
export class ProjectIdentity {
  #revision = 0;
  // Covers every accepted change, even one without an observable projection.
  #generation = 0;
  get revision(): number {
    return this.#revision;
  }
  #records = new Map<string, IdentityRecord>();
  #scopes = new Map<string, IdentityRecord[]>();
  #leaves = new Map<string, IdentityRecord[]>();
  #witnesses = new Map<string, string | null>();
  #persistedAvailability = new Map<string, CheckoutRecord["availability"]>();
  #sources = new Set<string>();
  #current = new Map<string, ReadonlySet<string>>();
  #authoritative = false;
  #remotes = new Map<string, CheckoutRemote>();
  #anchors = new Map<string, string>();
  #groups = new Map<string, RemoteGroup>();
  #activeAnchors = new Map<string, string>();
  #departures = new Map<string, string>();
  #successors = new Map<string, string>();
  #listeners = new Set<(directories: ReadonlySet<string>) => void>();
  #pendingChanges?: Set<string>;
  #preparedLearn = new WeakMap<PreparedProjectIdentityLearn, LearnCandidate>();
  #preparationQueue = new IdentityPreparationQueue();
  #repoInventories = new Map<
    string,
    { canonicalRoot: string; inventory: InventoryRows | undefined }
  >();
  constructor(
    readonly history?: {
      list(): CheckoutRecord[];
      authority?(): CheckoutAuthority | undefined;
      remotes?(): CheckoutRemote[];
      anchors?(): CheckoutRemoteAnchor[];
      departures?(): CheckoutRemoteAnchor[];
      save(
        rows: readonly CheckoutRecord[],
        authority?: CheckoutAuthority,
        remotes?: readonly CheckoutRemote[],
        anchors?: readonly CheckoutRemoteAnchor[],
        departures?: readonly CheckoutRemoteAnchor[],
      ): void;
    },
    /** Only this instance can supply the unqualified, pre-registry history. */
    readonly legacyInstance = "",
  ) {
    for (const r of history?.list() ?? []) {
      const k = key(r);
      this.#persistedAvailability.set(k, r.availability);
      this.#records.set(k, {
        ...r,
        availability: "unknown",
        inventory: "unknown",
      });
      this.#sources.add(r.source);
    }
    const authority = history?.authority?.();
    if (authority) {
      this.#sources = new Set(authority.sources);
      this.#current = new Map(
        authority.scopes.map((
          { source, scope, owners },
        ) => [JSON.stringify([source, scope]), new Set(owners)]),
      );
      this.#authoritative = true;
    }
    this.#remotes = new Map(history?.remotes?.().map((r) => [r.repository, r]));
    this.#anchors = new Map(
      history?.anchors?.().map((a) => [a.remote, a.repository]),
    );
    const { groups, anchors } = finishPreparation(this.#prepareRemoteGroups(
      this.#records,
      this.#sources,
      this.#current,
      this.#remotes,
    ));
    this.#groups = groups;
    this.#activeAnchors = anchors;
    this.#departures = new Map(
      history?.departures?.().map((r) => [r.repository, r.remote]),
    );
    this.#successors = finishPreparation(
      this.#resolveSuccessors(this.#departures, anchors),
    );
    const { scopes, leaves, witnesses } = finishPreparation(this.#prepareIndex(
      this.#records,
      this.#sources,
      this.#current,
    ));
    this.#scopes = scopes;
    this.#leaves = leaves;
    this.#witnesses = witnesses;
  }
  #source(instance: string, source: string): string {
    return instance === this.legacyInstance &&
        !source.startsWith(instanceSourcePrefix)
      ? source
      : instanceSourcePrefix + nativeProjectKey(instance, source);
  }
  #contributor(source: string): [instance: string, native: string] {
    if (source.startsWith(instanceSourcePrefix)) {
      try {
        const parts = parseJson(source.slice(instanceSourcePrefix.length));
        if (
          Array.isArray(parts) && parts.length === 2 &&
          parts.every((v) => typeof v === "string")
        ) {
          return [parts[0], parts[1]];
        }
      } catch {
        // Old sources are opaque strings, not necessarily qualified keys.
      }
    }
    return [this.legacyInstance, source];
  }
  records(): CheckoutRecord[] {
    return structuredClone([...this.#records.values()]);
  }
  listen(listener: (directories: ReadonlySet<string>) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  #publish(directories: ReadonlySet<string>): void {
    if (!directories.size || !this.#listeners.size) return;
    if (this.#pendingChanges) {
      for (const directory of directories) this.#pendingChanges.add(directory);
      return;
    }
    const pending = this.#pendingChanges = new Set(directories);
    // Order and checkout projections consume the committed change first.
    queueMicrotask(() => {
      this.#pendingChanges = undefined;
      for (const listener of this.#listeners) listener(pending);
    });
  }
  remember(
    directory: string,
    repoID: string,
    recordedRoot?: string,
    instance = this.legacyInstance,
  ): IdentityChange {
    return this.finishPreparedLearn(
      this.prepareRemember(directory, repoID, recordedRoot, instance),
    );
  }
  prepareRemember(
    directory: string,
    repoID: string,
    recordedRoot?: string,
    instance = this.legacyInstance,
  ): PreparedProjectIdentityLearn {
    const rows = [...this.#records.values()].filter((r) =>
      this.#sources.has(r.source) && r.repoID === repoID &&
      this.#contributor(r.source)[0] === instance
    );
    if (!rows.length || new Set(rows.map((r) => r.source)).size !== 1) {
      return this.prepareCurrent();
    }
    const previous = rows.find((r) => r.scope === directory);
    if (
      previous &&
      (recordedRoot === undefined || previous.leafDirectory === recordedRoot)
    ) return this.prepareCurrent();
    const leafDirectory = recordedRoot ??
      this.leaf(directory, repoID, instance);
    const known = rows.find((r) => r.leafDirectory === leafDirectory);
    const { repository: _, ...base } = rows[0];
    const record: IdentityRecord = {
      ...base,
      scope: directory,
      leafDirectory,
      proven: recordedRoot !== undefined || known?.proven === true,
      kind: known?.kind ?? "unknown",
      availability: known?.availability ?? "unknown",
      inventory: known?.inventory ?? "unknown",
      ...(known?.repository ? { repository: known.repository } : {}),
    };
    const records = new Map(this.#records);
    records.set(key(record), record);
    return this.#prepareCurrentAcceptance(
      records,
      this.#sources,
      this.#current,
      this.#authoritative,
    );
  }

  prepareCurrent(): PreparedProjectIdentityLearn {
    return this.#prepared(undefined);
  }

  #prepared(acceptance: Acceptance | undefined): PreparedProjectIdentityLearn {
    const token: PreparedProjectIdentityLearn = Object.freeze({
      [learnPlan]: true as const,
    });
    this.#preparedLearn.set(token, {
      generation: this.#generation,
      acceptance,
    });
    return token;
  }
  learn(
    seeds: readonly ProjectSeed[],
    instance = this.legacyInstance,
  ): IdentityChange {
    return this.#saveAcceptance(
      finishPreparation(this.#prepareLearn(seeds, instance)),
    );
  }

  /** Serialize multi-turn preparation and commit transactions against this
   * identity owner so concurrent sliced producers never abort each other's
   * generation in a livelock. Foreground work runs ahead of queued background
   * work. */
  serializePreparation<T>(
    priority: IdentityPreparationPriority,
    work: () => Promise<T>,
    current?: () => boolean,
  ): Promise<T | undefined> {
    return this.#preparationQueue.enqueue(priority, work, current);
  }

  /** Prepare only; seeds must remain immutable while this computation is suspended. */
  prepareLearn(
    seeds: readonly ProjectSeed[],
    instance = this.legacyInstance,
    options: {
      signal?: AbortSignal;
      current?: () => boolean;
      startSlice?: () => (rows?: number) => void;
      yieldToIO?: (phase: PreparationPhase) => Promise<void>;
    } = {},
  ): Promise<PreparedProjectIdentityLearn | undefined> {
    return this.#runPreparation(this.#prepareLearn(seeds, instance), options);
  }

  /** Slice Git evidence reconciliation through the shared 4 ms serving turn. */
  prepareEvidence(
    facts: ProjectEvidence,
    options: {
      signal?: AbortSignal;
      current?: () => boolean;
      startSlice?: () => (rows?: number) => void;
      yieldToIO?: (phase: PreparationPhase) => Promise<void>;
    } = {},
  ): Promise<PreparedProjectIdentityLearn | undefined> {
    return this.prepareEvidenceBatch([facts], options);
  }

  /** Slice a batch of Git evidence facts through the shared 4 ms serving turn. */
  prepareEvidenceBatch(
    batch: readonly ProjectEvidence[],
    options: {
      signal?: AbortSignal;
      current?: () => boolean;
      startSlice?: () => (rows?: number) => void;
      yieldToIO?: (phase: PreparationPhase) => Promise<void>;
    } = {},
  ): Promise<PreparedProjectIdentityLearn | undefined> {
    return this.#runPreparation(
      this.#prepareReconcileEvidenceBatch(batch),
      options,
    );
  }

  async #runPreparation(
    work: Preparation<Acceptance | undefined>,
    options: {
      signal?: AbortSignal;
      current?: () => boolean;
      startSlice?: () => (rows?: number) => void;
      yieldToIO?: (phase: PreparationPhase) => Promise<void>;
    } = {},
  ): Promise<PreparedProjectIdentityLearn | undefined> {
    const generation = this.#generation;
    const current = () =>
      !options.signal?.aborted && (options.current?.() ?? true) &&
      generation === this.#generation;
    while (current()) {
      const prepareSlice = () => {
        if (!current()) return;
        const endSlice = options.startSlice?.();
        const deadline = performance.now() + seedPreparationBudgetMs;
        let phase: PreparationPhase = "snapshot";
        let processed = 0;
        try {
          for (let rows = 0; rows < preparationRows; rows++) {
            const step = work.next();
            processed++;
            if (step.done) {
              const token = this.#prepared(step.value);
              return { token };
            }
            phase = step.value;
            if (performance.now() >= deadline) break;
          }
          return { phase };
        } finally {
          endSlice?.(processed);
        }
      };
      const slice = await runServingTurn(prepareSlice);
      if (!slice) return;
      if (slice.token) return slice.token;
      await options.yieldToIO?.(slice.phase);
    }
    return undefined;
  }

  isPreparedLearnCurrent(plan: PreparedProjectIdentityLearn): boolean {
    const candidate = this.#preparedLearn.get(plan);
    return candidate?.generation === this.#generation;
  }

  /** Direct composition uses the same candidate as the prepared path, without
   * opening a second owner or separating its transaction from publication. */
  finishPreparedLearn(plan: PreparedProjectIdentityLearn): IdentityChange {
    const prepared = this.#preparedLearn.get(plan);
    this.#preparedLearn.delete(plan);
    return this.#saveAcceptance(prepared?.acceptance);
  }

  /** A private topology view lets dependent projections prepare without
   * changing the acknowledged identity or starting the checkout write. */
  previewPreparedLearn(plan: PreparedProjectIdentityLearn): {
    readonly topology: PreparedProjectTopology;
    readonly change: IdentityChange;
    current(): boolean;
    rankEvidence(): Generator<void, ProjectRankEvidence[], void>;
  } | undefined {
    const prepared = this.#preparedLearn.get(plan);
    if (!prepared || prepared.generation !== this.#generation) return;
    const candidate = prepared.acceptance;
    const identity = candidate
      ? new ProjectIdentity(undefined, this.legacyInstance)
      : this;
    if (candidate) {
      if (candidate.patchRecords) {
        identity.#records = new Map(this.#records);
        identity.#sources = this.#sources;
        identity.#current = this.#current;
        identity.#authoritative = this.#authoritative;
        identity.#remotes = this.#remotes;
        identity.#groups = this.#groups;
        identity.#anchors = this.#anchors;
        identity.#activeAnchors = this.#activeAnchors;
        identity.#departures = this.#departures;
        identity.#successors = this.#successors;
        identity.#scopes = new Map(
          [...this.#scopes].map(([k, rows]) => [k, [...rows]]),
        );
        identity.#leaves = new Map(
          [...this.#leaves].map(([k, rows]) => [k, [...rows]]),
        );
        identity.#witnesses = this.#witnesses;
      }
      identity.#installAcceptance(candidate);
    }
    return {
      topology: {
        leaf: (directory, repo, instance) =>
          identity.leaf(directory, repo, instance),
        topology: (directory) => identity.topology(directory),
        retired: (directory) => identity.retired(directory),
        grouped: (directory) => identity.grouped(directory),
        successor: (directory) => identity.successor(directory),
        separates: (directory, previousRoot) =>
          identity.separates(directory, previousRoot),
        compatibleRemote: (directory, previousRoot) =>
          identity.compatibleRemote(directory, previousRoot),
      },
      change: candidate?.change ?? unchanged(),
      current: () => this.isPreparedLearnCurrent(plan),
      rankEvidence: () => identity.#prepareRankEvidence(),
    };
  }

  /** Complete facts for the prepared identity view. An absent key provides
   * no positive topology, retention or remote evidence. */
  *#prepareRankEvidence(): Generator<void, ProjectRankEvidence[], void> {
    const keys = new Set<string>();
    for (
      const paths of [
        this.#leaves.keys(),
        this.#remotes.keys(),
        this.#successors.keys(),
      ]
    ) {
      for (const path of paths) {
        keys.add(path);
        yield;
      }
    }
    const facts: ProjectRankEvidence[] = [];
    for (const directory of keys) {
      const work = this.#prepareTopology(directory);
      let step = work.next();
      while (!step.done) {
        yield;
        step = work.next();
      }
      const topology = step.value;
      let present = false;
      const rows = this.#leaves.get(directory);
      let retired = !!rows?.length;
      for (const row of rows ?? []) {
        if (row.availability === "present") present = true;
        if (row.inventory !== "current" || row.availability !== "removed") {
          retired = false;
        }
        yield;
      }
      facts.push({
        directory,
        topology,
        grouped: remoteProjectGroup(topology) !== undefined,
        successor: this.#successors.get(directory),
        retired,
        present,
        remote: this.#remotes.get(directory)?.remote,
      });
      yield;
    }
    return facts;
  }

  *#isUnchangedLearn(
    seeds: readonly ProjectSeed[],
    instance: string,
  ): Preparation<boolean> {
    if (!seeds.length || !this.#records.size) return false;
    const reported = new Map<string, Set<string>>();
    const sources = new Set<string>();
    const verifiedInventories = new Map<
      string,
      Set<InventoryRows | undefined>
    >();
    for (const seed of seeds) {
      yield "snapshot";
      if (seed.topology === null && !seed.identities) return false;
      if (!seed.identities && seed.topology) return false;
      for (const fact of seed.identities ?? []) {
        if (fact.repository || fact.historicalRoots?.length) return false;
        const source = this.#source(instance, fact.source);
        sources.add(source);
        const scopeKey = nativeProjectKey(source, seed.directory);
        let owners = reported.get(scopeKey);
        if (!owners) reported.set(scopeKey, owners = new Set());
        owners.add(fact.repoID);
        const existing = this.#records.get(
          key({ source, repoID: fact.repoID, scope: seed.directory }),
        );
        if (!existing) return false;
        const repoKey = nativeProjectKey(source, fact.repoID);
        const repoMeta = this.#repoInventories.get(repoKey);
        if (!repoMeta) return false;
        const canonicalRoot = fact.canonicalRoot ?? repoMeta.canonicalRoot;
        if (
          canonicalRoot !== repoMeta.canonicalRoot ||
          existing.canonicalRoot !== canonicalRoot
        ) return false;
        if (
          fact.recordedRoot !== undefined && fact.recordedRoot !== null &&
          existing.leafDirectory !== fact.recordedRoot
        ) return false;
        if (fact.recordedRoot === null && existing.proven) return false;
        const expectInv = fact.inventory === undefined ? "unknown" : "current";
        if (existing.inventory !== expectInv) return false;
        let seenInv = verifiedInventories.get(repoKey);
        if (!seenInv?.has(fact.inventory)) {
          const sameInv = fact.inventory === repoMeta.inventory ||
            (fact.inventory !== undefined && repoMeta.inventory !== undefined &&
              sameInventoryRows(fact.inventory, repoMeta.inventory));
          if (!sameInv) return false;
          if (!seenInv) verifiedInventories.set(repoKey, seenInv = new Set());
          seenInv.add(fact.inventory);
        }
      }
    }
    if (reported.size > 0 && !this.#authoritative) return false;
    for (const source of sources) {
      if (!this.#sources.has(source)) return false;
    }
    if (sources.size > 0) {
      for (const source of this.#sources) {
        if (
          source !== gitSource && this.#contributor(source)[0] === instance &&
          !sources.has(source)
        ) return false;
      }
    }
    for (const [scopeKey, owners] of reported) {
      const existing = this.#current.get(scopeKey);
      if (!existing || existing.size !== owners.size) return false;
      for (const owner of owners) {
        if (!existing.has(owner)) return false;
      }
    }
    return true;
  }

  *#prepareLearn(
    seeds: readonly ProjectSeed[],
    instance: string,
  ): Preparation<Acceptance | undefined> {
    if (yield* this.#isUnchangedLearn(seeds, instance)) return undefined;
    const records = new Map<string, IdentityRecord>();
    const current = new Map<string, ReadonlySet<string>>();
    const repositories = new Map<string, string[]>();
    const scopes = new Map<string, string[]>();
    const nativeScopes = new Set<string>();
    const injected = this.#source(instance, "injected");
    const contributors = new Map<string, string>();
    const contributor = (source: string) => {
      let owner = contributors.get(source);
      if (owner === undefined) {
        owner = this.#contributor(source)[0];
        contributors.set(source, owner);
      }
      return owner;
    };
    const sourceRepo = (source: string, repoID: string) =>
      nativeProjectKey(source, repoID);
    const index = (k: string, r: IdentityRecord) => {
      append(repositories, sourceRepo(r.source, r.repoID), k);
      if (contributor(r.source) === instance) {
        append(scopes, r.scope, k);
        if (r.source !== injected) nativeScopes.add(r.scope);
      }
    };
    for (const [k, row] of this.#records) {
      records.set(k, row);
      index(k, row);
      yield "snapshot";
    }
    for (const [scope, owners] of this.#current) {
      current.set(scope, owners);
      yield "snapshot";
    }
    const reported = new Map<string, Set<string>>();
    const sources = new Set<string>();
    for (const seed of seeds) {
      yield "authority";
      for (const fact of seed.identities ?? []) {
        const source = this.#source(instance, fact.source);
        sources.add(source);
        const scope = nativeProjectKey(source, seed.directory);
        const owners = reported.get(scope) ?? new Set<string>();
        owners.add(fact.repoID);
        reported.set(scope, owners);
        yield "authority";
      }
    }
    // A positive grouped native population can prove an ownership revision.
    // Mere inventory disappearance cannot: empty/unavailable facts retain history.
    for (const [scope, owners] of reported) {
      current.set(scope, owners);
      yield "authority";
    }
    const selected = new Set<string>();
    for (const source of this.#sources) {
      if (
        source === gitSource || !sources.size ||
        contributor(source) !== instance
      ) {
        selected.add(source);
      }
      yield "authority";
    }
    for (const source of sources) {
      selected.add(source);
      yield "authority";
    }
    const put = (r: IdentityRecord) => {
      const k = key(r);
      const before = records.get(k);
      // Git evidence describes the leaf, not the native scope that reports it.
      if (
        before?.leafDirectory === r.leafDirectory &&
        before.repository !== undefined
      ) {
        r = {
          ...r,
          repository: before.repository,
          kind: before.kind,
          availability: before.availability,
          inventory: before.inventory,
        };
      }
      if (sameIdentityRecord(before, r)) return;
      records.set(k, r);
      if (!before) index(k, r);
    };
    const evidence = new Map<
      string,
      NonNullable<ProjectIdentityFact["repository"]>
    >();
    const inventoryCache = new Map<
      InventoryRows,
      ReadonlyMap<string, CheckoutRecord["kind"]>
    >();
    const repoStates = new Map<string, RepoBatchState>();
    function* initRepoState(repoKey: string): Preparation<RepoBatchState> {
      const existing = repoStates.get(repoKey);
      if (existing) return existing;
      const same = repositories.get(repoKey) ?? [];
      const leafKinds = new Map<
        string,
        {
          k: string;
          kind: CheckoutRecord["kind"];
          seq: number;
          locked: boolean;
        }
      >();
      const provenRoots = new Set<string>();
      for (const k of same) {
        const r = records.get(k)!;
        if (!leafKinds.has(r.leafDirectory)) {
          leafKinds.set(r.leafDirectory, {
            k,
            kind: r.kind,
            seq: 0,
            locked: r.repository !== undefined,
          });
        }
        if (r.proven) provenRoots.add(r.leafDirectory);
        yield "native-facts";
      }
      const state: RepoBatchState = {
        same,
        canonicalRoot: same.length
          ? records.get(same[0])?.canonicalRoot ?? ""
          : "",
        hasInventory: false,
        inventory: undefined,
        lastRawInventory: undefined,
        leafKinds,
        inventoryKinds: new Map(),
        provenRoots,
        seq: 0,
        recordSeq: new Map(),
        dirty: false,
      };
      repoStates.set(repoKey, state);
      return state;
    }
    function* flushRepo(state: RepoBatchState): Preparation<void> {
      if (!state.dirty) return;
      state.dirty = false;
      // Canonical relocation and pruning update facts once per repo, never discard affiliation.
      for (const k of state.same) {
        const r = records.get(k)!;
        const rSeq = state.recordSeq.get(k) ?? 0;
        const invKind = state.inventoryKinds.get(r.leafDirectory);
        const kind = invKind && invKind.seq > rSeq ? invKind.kind : r.kind;
        put({
          ...r,
          canonicalRoot: state.canonicalRoot,
          kind,
          inventory: state.hasInventory ? "current" : "unknown",
          availability: availability({ ...r, kind }, state.inventory),
        });
        yield "native-facts";
      }
    }
    for (const seed of seeds) {
      yield "native-facts";
      const facts = seed.identities ??
        (seed.topology && !nativeScopes.has(seed.directory)
          ? [{
            source: "injected",
            repoID: seed.topology.repoID,
            canonicalRoot: seed.topology.canonicalRoot,
            recordedRoot: seed.topology.leafDirectory,
          }]
          : []);
      for (const fact of facts) {
        yield "native-facts";
        const source = this.#source(instance, fact.source);
        selected.add(source);
        const repoKey = sourceRepo(source, fact.repoID);
        const state = yield* initRepoState(repoKey);
        const factSeq = ++state.seq;
        const canonicalRoot = fact.canonicalRoot ?? state.canonicalRoot;
        state.canonicalRoot = canonicalRoot;
        let inventory: ReadonlyMap<string, CheckoutRecord["kind"]> | undefined;
        let inventoryChanged = false;
        if (fact.inventory !== undefined) {
          if (fact.inventory === state.lastRawInventory && state.inventory) {
            inventory = state.inventory;
          } else {
            const cached = inventoryCache.get(fact.inventory);
            if (cached) {
              inventory = cached;
              inventoryChanged = cached !== state.inventory;
            } else if (
              state.lastRawInventory && state.inventory &&
              sameInventoryRows(fact.inventory, state.lastRawInventory)
            ) {
              inventory = state.inventory;
              inventoryCache.set(fact.inventory, inventory);
            } else {
              const built = new Map<string, CheckoutRecord["kind"]>();
              for (const row of fact.inventory) {
                // Match Array.find: the first kind for a directory wins.
                if (!built.has(row.directory)) {
                  built.set(row.directory, row.kind);
                }
                yield "native-facts";
              }
              inventory = built;
              inventoryCache.set(fact.inventory, built);
              inventoryChanged = true;
            }
          }
        }
        const recordKey = key({
          source,
          repoID: fact.repoID,
          scope: seed.directory,
        });
        const previous = records.get(recordKey);
        const recorded = fact.recordedRoot ??
          (previous?.proven ? previous.leafDirectory : undefined);
        const longest = recorded === undefined
          ? longestMatchingRoot(
            seed.directory,
            fact.recordedRoot === null,
            inventory,
            state.provenRoots,
            fact.historicalRoots,
            canonicalRoot,
          )
          : undefined;
        const root = recorded ?? longest ??
          ((fact.repository?.evidence === "worktree-metadata" ||
              fact.repository?.evidence === "name") &&
              within(seed.directory, fact.repository.checkout)
            ? fact.repository.checkout
            : undefined);
        const leafDirectory = root ?? seed.directory;
        const proven = root !== undefined;
        // Old kind is read from the original same-repo snapshot, in insertion order.
        const firstEntry = state.leafKinds.get(leafDirectory);
        const prevInv = firstEntry && !firstEntry.locked
          ? state.inventoryKinds.get(leafDirectory)
          : undefined;
        const previousKind = firstEntry
          ? (prevInv && prevInv.seq > firstEntry.seq
            ? prevInv.kind
            : firstEntry.kind)
          : undefined;
        const kind = inventory?.get(leafDirectory) ??
          previousKind ??
          (leafDirectory === canonicalRoot ? "checkout" : "unknown");
        if (
          inventory !== undefined && (inventoryChanged || !state.hasInventory)
        ) {
          for (const [dir, invKind] of inventory) {
            state.inventoryKinds.set(dir, { kind: invKind, seq: factSeq });
          }
        }
        state.hasInventory = fact.inventory !== undefined;
        state.inventory = inventory;
        state.lastRawInventory = fact.inventory;
        state.dirty = true;
        const beforeLeaf = previous?.leafDirectory;
        const beforeProven = previous?.proven;
        put({
          source,
          repoID: fact.repoID,
          scope: seed.directory,
          canonicalRoot,
          leafDirectory,
          proven,
          kind,
          inventory: fact.inventory === undefined ? "unknown" : "current",
          availability: availability(
            { leafDirectory, kind, proven },
            inventory,
          ),
        });
        if (!state.same.length) {
          state.same = repositories.get(repoKey) ?? state.same;
        }
        const stored = records.get(recordKey)!;
        state.recordSeq.set(recordKey, factSeq);
        if (beforeLeaf !== undefined && beforeLeaf !== stored.leafDirectory) {
          if (state.leafKinds.get(beforeLeaf)?.k === recordKey) {
            state.leafKinds.delete(beforeLeaf);
            for (const other of state.same) {
              const row = records.get(other)!;
              if (row.leafDirectory === beforeLeaf) {
                state.leafKinds.set(beforeLeaf, {
                  k: other,
                  kind: row.kind,
                  seq: state.recordSeq.get(other) ?? 0,
                  locked: row.repository !== undefined,
                });
                break;
              }
            }
          }
          if (beforeProven) {
            let stillProven = false;
            for (const other of state.same) {
              const row = records.get(other)!;
              if (row.proven && row.leafDirectory === beforeLeaf) {
                stillProven = true;
                break;
              }
            }
            if (!stillProven) state.provenRoots.delete(beforeLeaf);
          }
        }
        const leafSlot = state.leafKinds.get(stored.leafDirectory);
        if (!leafSlot || leafSlot.k === recordKey) {
          state.leafKinds.set(stored.leafDirectory, {
            k: recordKey,
            kind: stored.kind,
            seq: factSeq,
            locked: stored.repository !== undefined,
          });
        }
        if (stored.proven) state.provenRoots.add(stored.leafDirectory);
        if (fact.repository?.checkout === leafDirectory) {
          evidence.set(leafDirectory, fact.repository);
        }
      }
      // Legacy null means loss of inventory, not loss of a durable native edge.
      if (seed.topology === null && !seed.identities) {
        const scopeKeys = scopes.get(seed.directory) ?? [];
        for (const k of scopeKeys) {
          const r = records.get(k)!;
          const repoState = repoStates.get(sourceRepo(r.source, r.repoID));
          if (repoState?.dirty) yield* flushRepo(repoState);
        }
        for (const k of scopeKeys) {
          const r = records.get(k)!;
          put({
            ...r,
            availability: "unknown",
            inventory: "unknown",
          });
          const repoState = repoStates.get(sourceRepo(r.source, r.repoID));
          if (repoState) {
            repoState.recordSeq.set(k, ++repoState.seq);
          }
          yield "native-facts";
        }
      }
    }
    for (const state of repoStates.values()) {
      yield* flushRepo(state);
    }
    const repoInventories = new Map<
      string,
      { canonicalRoot: string; inventory: InventoryRows | undefined }
    >();
    for (const [repoKey, state] of repoStates) {
      repoInventories.set(repoKey, {
        canonicalRoot: state.canonicalRoot,
        inventory: state.lastRawInventory,
      });
    }
    const owner = (r: IdentityRecord) =>
      r.source !== gitSource && contributor(r.source) === instance;
    const remotes = yield* this.#prepareEvidence(records, evidence, owner);
    return yield* this.#prepareAcceptance(
      records,
      selected,
      current,
      this.#authoritative || reported.size > 0,
      remotes,
      repoInventories,
    );
  }
  evidenceRequest(
    directory: string,
    roster: readonly string[] | ReadonlySet<string>,
  ): ProjectEvidenceRequest {
    const rows = this.#leaves.get(directory) ?? this.#scopes.get(directory) ??
      [];
    const canonicals = new Set(
      rows.flatMap((r) =>
        r.source !== gitSource && r.canonicalRoot ? [r.canonicalRoot] : []
      ),
    );
    const rosterSet = roster instanceof Set ? roster : new Set(roster);
    const candidates = new Set([
      ...canonicals,
      ...rows.flatMap((r) =>
        r.repository && r.repository !== UNKNOWN_REPOSITORY
          ? [r.repository]
          : []
      ),
      ...dotPrefixRosterCandidates(directory, rosterSet),
    ]);
    candidates.delete(directory);
    return {
      directory,
      candidates: [...candidates],
      canonical: canonicals.size === 1 && rows.some((r) => !r.proven)
        ? [...canonicals][0]
        : undefined,
    };
  }
  /** Git observations name checkouts, not native session owners. */
  reconcileEvidence(
    facts: ProjectEvidence,
  ): IdentityChange {
    return this.reconcileEvidenceBatch([facts]);
  }
  reconcileEvidenceBatch(
    batch: readonly ProjectEvidence[],
  ): IdentityChange {
    return this.finishPreparedLearn(this.prepareReconcileEvidenceBatch(batch));
  }
  prepareReconcileEvidence(
    facts: ProjectEvidence,
  ): PreparedProjectIdentityLearn {
    return this.prepareReconcileEvidenceBatch([facts]);
  }
  prepareReconcileEvidenceBatch(
    batch: readonly ProjectEvidence[],
  ): PreparedProjectIdentityLearn {
    return this.#prepared(
      finishPreparation(this.#prepareReconcileEvidenceBatch(batch)),
    );
  }
  *#prepareReconcileEvidenceBatch(
    batch: readonly ProjectEvidence[],
  ): Preparation<Acceptance | undefined> {
    if (!batch.length) return undefined;
    const recordOverlay = new Map<string, IdentityRecord>();
    const remoteOverlay = new Map<string, CheckoutRemote>();
    const addedLeaves = new Map<string, IdentityRecord[]>();
    const overlayTouchedRoots = new Set<string>();
    let addedGitSource = false;
    let nativeLeafOrSourceChanged = false;

    const isCurrent = (r: IdentityRecord): boolean => {
      const owners = this.#current.get(nativeProjectKey(r.source, r.scope));
      return (this.#sources.has(r.source) ||
        (addedGitSource && r.source === gitSource)) &&
        (!owners || owners.has(r.repoID));
    };

    const currentRowsForLeaf = (checkout: string): IdentityRecord[] => {
      const result: IdentityRecord[] = [];
      const seen = new Set<string>();
      for (const base of this.#leaves.get(checkout) ?? []) {
        const k = key(base);
        const row = recordOverlay.get(k) ?? base;
        if (row.leafDirectory !== checkout) continue;
        seen.add(k);
        result.push(row);
      }
      for (const added of addedLeaves.get(checkout) ?? []) {
        const k = key(added);
        if (seen.has(k)) continue;
        const row = recordOverlay.get(k) ?? added;
        if (row.leafDirectory !== checkout) continue;
        seen.add(k);
        result.push(row);
      }
      return result;
    };

    const putOverlay = (k: string, next: IdentityRecord): void => {
      const before = recordOverlay.get(k) ?? this.#records.get(k);
      recordOverlay.set(k, next);
      if (
        before?.canonicalRoot !== next.canonicalRoot ||
        before?.repository !== next.repository ||
        before?.leafDirectory !== next.leafDirectory
      ) {
        for (
          const root of [
            before?.canonicalRoot,
            before?.repository,
            next.canonicalRoot,
            next.repository,
          ]
        ) {
          if (root !== undefined) overlayTouchedRoots.add(root);
        }
      }
    };

    const hasOtherLeaf = (checkout: string): boolean => {
      if (!overlayTouchedRoots.has(checkout)) {
        const w = this.#witnesses.get(checkout);
        return w !== undefined && w !== checkout;
      }
      for (const r of recordOverlay.values()) {
        if (
          isCurrent(r) &&
          (r.canonicalRoot === checkout || r.repository === checkout) &&
          r.leafDirectory !== checkout
        ) {
          return true;
        }
      }
      for (const [k, base] of this.#records) {
        if (recordOverlay.has(k)) continue;
        if (
          isCurrent(base) &&
          (base.canonicalRoot === checkout ||
            base.repository === checkout) &&
          base.leafDirectory !== checkout
        ) {
          return true;
        }
      }
      return false;
    };

    for (const { directory, repository } of batch) {
      yield "git-evidence";
      if (repository === undefined) continue;
      if (repository === null) {
        const previous = remoteOverlay.get(directory) ??
          this.#remotes.get(directory);
        if (!previous || previous.remote === null) continue;
        remoteOverlay.set(directory, {
          repository: directory,
          remote: null,
          firstSeen: previous.firstSeen,
          readAt: Date.now(),
        });
        continue;
      }
      const { checkout } = repository;
      if (repository.present && currentRowsForLeaf(checkout).length === 0) {
        const record: IdentityRecord = {
          source: gitSource,
          repoID: gitID(checkout),
          scope: checkout,
          canonicalRoot: checkout,
          leafDirectory: checkout,
          kind: "checkout",
          availability: "present",
          proven: true,
          inventory: "current",
        };
        const k = key(record);
        putOverlay(k, record);
        append(addedLeaves, checkout, record);
        if (!this.#sources.has(gitSource)) addedGitSource = true;
      }
      if (
        checkout !== directory &&
        (repository.evidence === "worktree-metadata" ||
          repository.evidence === "name")
      ) {
        for (const baseRow of this.#scopes.get(directory) ?? []) {
          yield "git-evidence";
          const k = key(baseRow);
          const r = recordOverlay.get(k) ?? baseRow;
          if (!r.proven && r.scope === directory) {
            const moved: IdentityRecord = {
              ...r,
              leafDirectory: checkout,
              proven: true,
            };
            putOverlay(k, moved);
            append(addedLeaves, checkout, moved);
            if (r.source !== gitSource) nativeLeafOrSourceChanged = true;
          }
        }
      }
      const own = currentRowsForLeaf(checkout);
      const recordedRepo = yield* recordedRepository(
        own,
        () => hasOtherLeaf(checkout),
        repository,
      );
      for (const r of own) {
        const next: IdentityRecord = {
          ...r,
          repository: recordedRepo,
          kind: recordedRepo === UNKNOWN_REPOSITORY
            ? r.kind
            : recordedRepo === checkout
            ? "checkout"
            : "worktree",
          availability: repository.present ? "present" : "removed",
          inventory: "current",
        };
        if (!sameIdentityRecord(r, next)) {
          putOverlay(key(r), next);
        }
        yield "git-evidence";
      }
      if (
        repository.present && repository.root && repository.remote !== undefined
      ) {
        const previous = remoteOverlay.get(repository.root) ??
          this.#remotes.get(repository.root);
        if (
          !previous ||
          previous.remote !== (repository.remote?.key ?? null) ||
          previous.owner !== repository.remote?.owner
        ) {
          const now = Date.now();
          remoteOverlay.set(repository.root, {
            repository: repository.root,
            remote: repository.remote?.key ?? null,
            ...(repository.remote?.owner
              ? { owner: repository.remote.owner }
              : {}),
            firstSeen: previous?.firstSeen ?? now,
            readAt: now,
          });
        }
      }
    }

    const changedEntries: Array<
      [string, IdentityRecord, IdentityRecord | undefined]
    > = [];
    for (const [k, row] of recordOverlay) {
      const before = this.#records.get(k);
      if (!sameIdentityRecord(before, row)) {
        changedEntries.push([k, row, before]);
      }
    }
    const remoteUpdates: CheckoutRemote[] = [];
    for (const [root, remote] of remoteOverlay) {
      const before = this.#remotes.get(root);
      if (
        !before || before.remote !== remote.remote ||
        before.owner !== remote.owner || before.readAt !== remote.readAt
      ) {
        remoteUpdates.push(remote);
      }
    }
    if (!changedEntries.length && !addedGitSource && !remoteUpdates.length) {
      return undefined;
    }

    const availabilityOnly = !addedGitSource && !remoteUpdates.length &&
      changedEntries.every(([, row, before]) =>
        isAvailabilityOnlyRecordChange(before, row) &&
        !affectsRemoteGroupAnchor(before, row, this.#remotes)
      );
    if (availabilityOnly) {
      const patchRecords = new Map<string, IdentityRecord>();
      const saveRows: CheckoutRecord[] = [];
      const repos = new Set<string>();
      const directories = new Set<string>();
      const orderRelevant = new Set<string>();
      for (const [k, row, before] of changedEntries) {
        patchRecords.set(k, row);
        repos.add(
          nativeProjectKey(this.#contributor(row.source)[0], row.repoID),
        );
        for (const dir of [row.scope, row.leafDirectory, row.canonicalRoot]) {
          if (dir) directories.add(dir);
        }
        if (
          row.availability === "present" &&
          before?.availability !== "present" &&
          this.#remotes.has(row.leafDirectory)
        ) {
          orderRelevant.add(row.leafDirectory);
        }
        const persisted = this.#persistedAvailability.get(k);
        if (needsDurableRecordSave(before, row, persisted)) {
          saveRows.push(durableRecordForSave(row, persisted, row.inventory));
        }
      }
      return {
        generation: this.#generation,
        records: this.#records,
        sources: this.#sources,
        current: this.#current,
        authoritative: this.#authoritative,
        remotes: this.#remotes,
        groups: this.#groups,
        anchors: this.#anchors,
        activeAnchors: this.#activeAnchors,
        departures: this.#departures,
        successors: this.#successors,
        index: { scopes: this.#scopes, leaves: this.#leaves },
        witnesses: this.#witnesses,
        patchRecords,
        preserveRepoInventories: true,
        durableSave: saveRows.length > 0,
        change: { repos, directories, availabilityOnly: true, orderRelevant },
        save: [saveRows, undefined, [], [], undefined],
      };
    }

    const records = new Map<string, IdentityRecord>();
    for (const [k, row] of this.#records) {
      records.set(k, row);
      yield "snapshot";
    }
    for (const [k, row] of recordOverlay) {
      records.set(k, row);
    }
    const sources = new Set(this.#sources);
    if (addedGitSource) sources.add(gitSource);
    let remotes = this.#remotes;
    if (remoteOverlay.size) {
      remotes = new Map<string, CheckoutRemote>();
      for (const [k, row] of this.#remotes) {
        remotes.set(k, row);
        yield "git-evidence";
      }
      for (const [k, row] of remoteOverlay) {
        remotes.set(k, row);
      }
    }
    return yield* this.#prepareAcceptance(
      records,
      sources,
      this.#current,
      this.#authoritative,
      remotes,
      undefined,
      !nativeLeafOrSourceChanged,
    );
  }
  *#prepareEvidence(
    records: Map<string, IdentityRecord>,
    evidence: ReadonlyMap<
      string,
      NonNullable<ProjectIdentityFact["repository"]>
    >,
    accept: (row: IdentityRecord) => boolean,
  ): Preparation<Map<string, CheckoutRemote>> {
    if (!evidence.size) return this.#remotes;
    const leaves: IdentityIndex = new Map();
    // For each potential root, retain its one witness leaf, or null if several
    // different leaves claim it. This preserves the distinct-leaf test below.
    const witnesses = new Map<string, string | null>();
    for (const r of records.values()) {
      yield "git-evidence";
      if (!accept(r)) continue;
      if (evidence.has(r.leafDirectory)) append(leaves, r.leafDirectory, r);
      for (const root of [r.canonicalRoot, r.repository]) {
        if (root === undefined || !evidence.has(root)) continue;
        const before = witnesses.get(root);
        if (before === undefined) witnesses.set(root, r.leafDirectory);
        else if (before !== r.leafDirectory) witnesses.set(root, null);
      }
    }
    for (const fact of evidence.values()) {
      const { checkout } = fact;
      const own = leaves.get(checkout) ?? [];
      const witness = witnesses.get(checkout);
      const repository = yield* recordedRepository(
        own,
        () => witness !== undefined && witness !== checkout,
        fact,
      );
      for (const r of own) {
        const next: IdentityRecord = {
          ...r,
          repository,
          kind: repository === UNKNOWN_REPOSITORY
            ? r.kind
            : repository === checkout
            ? "checkout"
            : "worktree",
          availability: fact.present ? "present" : "removed",
          inventory: "current",
        };
        if (!sameIdentityRecord(r, next)) {
          records.set(key(r), next);
        }
        yield "git-evidence";
      }
      yield "git-evidence";
    }
    const remotes = new Map<string, CheckoutRemote>();
    for (const [root, remote] of this.#remotes) {
      remotes.set(root, remote);
      yield "git-evidence";
    }
    const now = Date.now();
    for (const { present, root, remote } of evidence.values()) {
      yield "git-evidence";
      if (!present || !root || remote === undefined) continue;
      const previous = remotes.get(root);
      if (
        previous && previous.remote === (remote?.key ?? null) &&
        previous.owner === remote?.owner
      ) continue;
      remotes.set(root, {
        repository: root,
        remote: remote?.key ?? null,
        ...(remote?.owner ? { owner: remote.owner } : {}),
        firstSeen: previous?.firstSeen ?? now,
        readAt: now,
      });
    }
    return remotes;
  }
  #prepareCurrentAcceptance(
    records: Map<string, IdentityRecord>,
    sources: Set<string>,
    current: Map<string, ReadonlySet<string>>,
    authoritative: boolean,
    remotes = this.#remotes,
  ): PreparedProjectIdentityLearn {
    return this.#prepared(finishPreparation(this.#prepareAcceptance(
      records,
      sources,
      current,
      authoritative,
      remotes,
    )));
  }

  *#prepareAcceptance(
    records: Map<string, IdentityRecord>,
    sources: Set<string>,
    current: Map<string, ReadonlySet<string>>,
    authoritative: boolean,
    remotes: Map<string, CheckoutRemote>,
    repoInventories?: Map<
      string,
      { canonicalRoot: string; inventory: InventoryRows | undefined }
    >,
    preserveRepoInventories = false,
  ): Preparation<Acceptance | undefined> {
    const generation = this.#generation;
    const repos = new Set<string>(), directories = new Set<string>();
    const changed: IdentityRecord[] = [];
    const saveRows: CheckoutRecord[] = [];
    const affectedRecords = new Set<string>();
    for (const [k, row] of records) {
      const before = this.#records.get(k);
      if (before !== row && !sameIdentityRecord(before, row)) {
        changed.push(row);
        affectedRecords.add(k);
        const persisted = this.#persistedAvailability.get(k);
        if (needsDurableRecordSave(before, row, persisted)) {
          saveRows.push(durableRecordForSave(row, persisted, row.inventory));
        }
      }
      yield "changed-records";
    }
    const sourceChanged =
      !(yield* sameSet(this.#sources, sources, "changed-records"));
    const affectedScopes = new Set<string>();
    const scopeChanges: CheckoutAuthority["scopes"][number][] = [];
    for (const [k, owners] of current) {
      yield "changed-records";
      const before = this.#current.get(k);
      if (before && (yield* sameSet(before, owners, "changed-records"))) {
        continue;
      }
      affectedScopes.add(k);
      const [source, scope] = parseJson<[source: string, scope: string]>(k);
      const ownerIDs: string[] = [];
      for (const id of owners) {
        ownerIDs.push(id);
        yield "changed-records";
      }
      scopeChanges.push({ source, scope, owners: ownerIDs });
    }
    const remoteUpdates: CheckoutRemote[] = [];
    for (const remote of remotes.values()) {
      const before = this.#remotes.get(remote.repository);
      if (
        !before || before.remote !== remote.remote ||
        before.owner !== remote.owner || before.readAt !== remote.readAt
      ) {
        remoteUpdates.push(remote);
      }
      yield "changed-records";
    }
    if (
      !changed.length && !scopeChanges.length && !sourceChanged &&
      authoritative === this.#authoritative && !remoteUpdates.length
    ) return undefined;
    const { groups, anchors: activeAnchors } = yield* this.#prepareRemoteGroups(
      records,
      sources,
      current,
      remotes,
    );
    const departures = new Map<string, string>();
    for (const [repository, remote] of this.#departures) {
      departures.set(repository, remote);
      yield "projection";
    }
    for (const [remote, previous] of this.#activeAnchors) {
      const anchor = activeAnchors.get(remote);
      if (anchor && anchor !== previous) departures.set(previous, remote);
      yield "projection";
    }
    for (const [repository, remote] of departures) {
      if (activeAnchors.get(remote) === repository) {
        departures.delete(repository);
      }
      yield "projection";
    }
    const successors = yield* this.#resolveSuccessors(
      departures,
      activeAnchors,
    );
    const targetChanges = new Set<string>();
    for (const repository of successors.keys()) {
      if (successors.get(repository) !== this.#successors.get(repository)) {
        targetChanges.add(repository);
      }
      yield "projection";
    }
    for (const repository of this.#successors.keys()) {
      if (!successors.has(repository)) targetChanges.add(repository);
      yield "projection";
    }
    const sameGroups = new Map<RemoteGroup, boolean>();
    for (const [repository, group] of this.#groups) {
      yield "projection";
      const next = groups.get(repository);
      if (!next || next.key !== group.key || next.anchor !== group.anchor) {
        targetChanges.add(repository);
        continue;
      }
      // Every member shares the same RemoteGroup object. Compare a matching
      // remote's membership only once, even for a group of thousands.
      let same = sameGroups.get(group);
      if (same === undefined) {
        same = yield* sameSet(next.members, group.members, "projection");
        sameGroups.set(group, same);
      }
      if (!same) targetChanges.add(repository);
    }
    for (const repository of groups.keys()) {
      if (!this.#groups.has(repository)) targetChanges.add(repository);
      yield "projection";
    }
    for (const remote of remoteUpdates) {
      const previous = this.#remotes.get(remote.repository);
      if (
        previous?.remote !== remote.remote || previous?.owner !== remote.owner
      ) {
        targetChanges.add(remote.repository);
      }
      yield "projection";
    }
    const anchors = new Map<string, string>();
    for (const [remote, repository] of this.#anchors) {
      anchors.set(remote, repository);
      yield "projection";
    }
    const anchorUpdates: CheckoutRemoteAnchor[] = [];
    for (const [remote, repository] of activeAnchors) {
      if (anchors.get(remote) !== repository) {
        anchorUpdates.push({ remote, repository });
        anchors.set(remote, repository);
      }
      yield "projection";
    }
    for (const directory of targetChanges) {
      directories.add(directory);
      yield "projection";
    }
    for (const rows of [this.#records, records]) {
      for (const [k, r] of rows) {
        yield "projection";
        if (
          !sourceChanged && !affectedRecords.has(k) &&
          !(r.repository && targetChanges.has(r.repository)) &&
          !affectedScopes.has(nativeProjectKey(r.source, r.scope))
        ) continue;
        repos.add(nativeProjectKey(this.#contributor(r.source)[0], r.repoID));
        for (const directory of [r.scope, r.leafDirectory, r.canonicalRoot]) {
          if (directory) directories.add(directory);
        }
      }
    }
    let departuresChanged = departures.size !== this.#departures.size;
    const departureRows: CheckoutRemoteAnchor[] = [];
    for (const [repository, remote] of departures) {
      departuresChanged ||= this.#departures.get(repository) !== remote;
      departureRows.push({ repository, remote });
      yield "projection";
    }
    const authoritySources: string[] = [];
    if (authoritative) {
      for (const source of sources) {
        authoritySources.push(source);
        yield "projection";
      }
    }
    const indexResult = repos.size || directories.size
      ? yield* this.#prepareIndex(records, sources, current)
      : {
        scopes: this.#scopes,
        leaves: this.#leaves,
        witnesses: this.#witnesses,
      };
    const durableSave = saveRows.length > 0 ||
      remoteUpdates.length > 0 ||
      anchorUpdates.length > 0 ||
      departuresChanged ||
      (authoritative &&
        (scopeChanges.length > 0 || sourceChanged ||
          authoritative !== this.#authoritative));
    return {
      generation,
      records,
      sources,
      current,
      authoritative,
      remotes,
      groups,
      anchors,
      activeAnchors,
      departures,
      successors,
      index: { scopes: indexResult.scopes, leaves: indexResult.leaves },
      witnesses: indexResult.witnesses,
      ...(preserveRepoInventories ? { preserveRepoInventories: true } : {}),
      durableSave,
      change: { repos, directories },
      save: [
        saveRows,
        authoritative
          ? { sources: authoritySources, scopes: scopeChanges }
          : undefined,
        remoteUpdates,
        anchorUpdates,
        departuresChanged ? departureRows : undefined,
      ],
      ...(repoInventories ? { repoInventories } : {}),
    };
  }

  #saveAcceptance(candidate: Acceptance | undefined): IdentityChange {
    if (!candidate || candidate.generation !== this.#generation) {
      return unchanged();
    }
    if (
      !hasAcceptanceEffect(candidate, {
        authoritative: this.#authoritative,
        sources: this.#sources,
      })
    ) {
      return unchanged();
    }
    if (candidate.durableSave) this.history?.save(...candidate.save);
    return this.#publishAcceptance(candidate);
  }

  #publishAcceptance(candidate: Acceptance): IdentityChange {
    if (candidate.generation !== this.#generation) return unchanged();
    const effect = hasAcceptanceEffect(candidate, {
      authoritative: this.#authoritative,
      sources: this.#sources,
    });
    if (!effect) return unchanged();
    this.#installAcceptance(candidate);
    const { repos, directories } = candidate.change;
    if (!repos.size && !directories.size) return unchanged();
    this.#revision++;
    this.#publish(directories);
    return candidate.change;
  }

  #installAcceptance(candidate: Acceptance): void {
    this.#generation++;
    if (candidate.patchRecords) {
      for (const [k, row] of candidate.patchRecords) {
        const before = this.#records.get(k);
        this.#records.set(k, row);
        if (before) {
          const scopeRows = this.#scopes.get(row.scope);
          if (scopeRows) {
            const idx = scopeRows.indexOf(before);
            if (idx >= 0) scopeRows[idx] = row;
          }
          const leafRows = this.#leaves.get(row.leafDirectory);
          if (leafRows) {
            const idx = leafRows.indexOf(before);
            if (idx >= 0) leafRows[idx] = row;
          }
        }
      }
    } else {
      this.#records = candidate.records;
      this.#sources = candidate.sources;
      this.#current = candidate.current;
      this.#authoritative = candidate.authoritative;
      this.#remotes = candidate.remotes;
      this.#groups = candidate.groups;
      this.#anchors = candidate.anchors;
      this.#activeAnchors = candidate.activeAnchors;
      this.#departures = candidate.departures;
      this.#successors = candidate.successors;
      this.#scopes = candidate.index.scopes;
      this.#leaves = candidate.index.leaves;
      this.#witnesses = candidate.witnesses;
    }
    for (const row of candidate.save[0]) {
      this.#persistedAvailability.set(key(row), row.availability);
    }
    if (candidate.repoInventories) {
      for (const [repoKey, value] of candidate.repoInventories) {
        this.#repoInventories.set(repoKey, value);
      }
    } else if (!candidate.preserveRepoInventories) {
      this.#repoInventories.clear();
    }
  }
  *#prepareIndex(
    records: ReadonlyMap<string, IdentityRecord>,
    sources: ReadonlySet<string>,
    current: ReadonlyMap<string, ReadonlySet<string>>,
  ): Preparation<{
    scopes: IdentityIndex;
    leaves: IdentityIndex;
    witnesses: Map<string, string | null>;
  }> {
    const scopes: IdentityIndex = new Map(), leaves: IdentityIndex = new Map();
    const witnesses = new Map<string, string | null>();
    for (const r of records.values()) {
      yield "projection";
      if (!sources.has(r.source)) continue;
      const owners = current.get(nativeProjectKey(r.source, r.scope));
      if (owners && !owners.has(r.repoID)) continue;
      append(scopes, r.scope, r);
      append(leaves, r.leafDirectory, r);
      for (const root of [r.canonicalRoot, r.repository]) {
        if (root === undefined) continue;
        const before = witnesses.get(root);
        if (before === undefined) witnesses.set(root, r.leafDirectory);
        else if (before !== r.leafDirectory) witnesses.set(root, null);
      }
    }
    return { scopes, leaves, witnesses };
  }
  /** Remote equivalence comes only from recorded Git evidence, never native IDs. */
  *#prepareRemoteGroups(
    records: ReadonlyMap<string, IdentityRecord>,
    sources: ReadonlySet<string>,
    current: ReadonlyMap<string, ReadonlySet<string>>,
    remotes: ReadonlyMap<string, CheckoutRemote>,
  ): Preparation<
    { groups: Map<string, RemoteGroup>; anchors: Map<string, string> }
  > {
    const repositories = new Map<string, Set<string>>();
    const canonicals = new Set<string>();
    const presence = new Map<string, boolean>();
    for (const r of records.values()) {
      yield "projection";
      if (!sources.has(r.source)) continue;
      const owners = current.get(JSON.stringify([r.source, r.scope]));
      if (owners && !owners.has(r.repoID)) continue;
      const root = r.repository;
      const remote = root && remotes.get(root);
      if (!root || !remote || !remote.remote) continue;
      const members = repositories.get(remote.remote) ?? new Set();
      members.add(root);
      repositories.set(remote.remote, members);
      if (remotes.get(r.canonicalRoot)?.remote === remote.remote) {
        canonicals.add(r.canonicalRoot);
      }
      if (r.leafDirectory === root) {
        const removed = r.inventory === "current" &&
          r.availability === "removed";
        presence.set(root, (presence.get(root) ?? true) && removed);
      }
    }
    const groups = new Map<string, RemoteGroup>();
    const anchors = new Map<string, string>();
    for (const [key, members] of repositories) {
      yield "projection";
      const previous = this.#anchors.get(key);
      if (members.size < 2 && !previous) continue;
      const order = (a: string, b: string) =>
        remotes.get(a)!.firstSeen - remotes.get(b)!.firstSeen ||
        pathOrder(a, b);
      let first: string | undefined, firstLive: string | undefined;
      let canonical: string | undefined, canonicalLive: string | undefined;
      for (const root of members) {
        const live = presence.get(root) !== true;
        if (first === undefined || order(root, first) < 0) first = root;
        if (live && (firstLive === undefined || order(root, firstLive) < 0)) {
          firstLive = root;
        }
        if (canonicals.has(root)) {
          if (canonical === undefined || order(root, canonical) < 0) {
            canonical = root;
          }
          if (
            live &&
            (canonicalLive === undefined || order(root, canonicalLive) < 0)
          ) canonicalLive = root;
        }
        yield "projection";
      }
      const anchor = previous && members.has(previous) &&
          (presence.get(previous) !== true || firstLive === undefined)
        ? previous
        : (!previous
          ? firstLive === undefined ? canonical : canonicalLive
          : undefined) ?? firstLive ?? first!;
      anchors.set(key, anchor);
      if (members.size > 1) {
        const group = { key, anchor, members };
        for (const repository of members) {
          groups.set(repository, group);
          yield "projection";
        }
      }
    }
    return { groups, anchors };
  }
  /** Unqualified paths use only exact, unambiguous shared checkout evidence. */
  leaf(
    directory: string,
    repoID?: string,
    instance = repoID === undefined ? undefined : this.legacyInstance,
  ): string {
    const relevant = (r: IdentityRecord) =>
      instance === undefined || this.#contributor(r.source)[0] === instance;
    const rows = (this.#scopes.get(directory) ?? []).filter((r) =>
      relevant(r) && (repoID === undefined || r.repoID === repoID)
    );
    const roots = new Set(rows.map((r) => r.leafDirectory));
    if (roots.size === 1) return [...roots][0];
    if (roots.size > 1 || repoID === undefined) return directory;
    // A live metadata scope can arrive before its grouped seed. Only this owner
    // may use native-qualified learned boundaries; clients use exact projection.
    return [...this.#records.values()].filter((r) =>
      relevant(r) && this.#sources.has(r.source) && r.repoID === repoID &&
      r.proven &&
      within(directory, r.leafDirectory)
    ).sort((a, b) => b.leafDirectory.length - a.leafDirectory.length)[0]
      ?.leafDirectory ?? directory;
  }
  topology(directory: string): ProjectTopology | undefined {
    return finishPreparation(this.#prepareTopology(directory));
  }

  *#prepareTopology(
    directory: string,
  ): Preparation<ProjectTopology | undefined> {
    const rows = this.#leaves.get(directory) ?? [];
    const repositories = new Set<string>();
    for (const row of rows) {
      if (row.repository !== undefined) repositories.add(row.repository);
      yield "projection";
    }
    if (repositories.size === 1) {
      // A recorded repository outranks native project claims about this path.
      const root = [...repositories][0];
      const owners = root === UNKNOWN_REPOSITORY
        ? rows
        : this.#leaves.get(root)?.length
        ? this.#leaves.get(root)!
        : rows;
      let owner = owners[0];
      for (const candidate of owners) {
        if (this.#recordedOwnerOrder(candidate, owner) < 0) owner = candidate;
        yield "projection";
      }
      const repoID = owner.canonicalRoot ? owner.repoID : gitID(root);
      return this.#topologyFor(directory, owner, root, repoID);
    }
    // Independent contributors may describe the same checkout, but an
    // ambiguous native parent is not proof to merge physical directories.
    if (!rows.length) return;
    const canonical = rows[0].canonicalRoot;
    const contributors = new Map<string, string>();
    for (const row of rows) {
      if (row.canonicalRoot !== canonical) return;
      const instance = this.#contributor(row.source)[0];
      const native = nativeProjectKey(row.source, row.repoID);
      const before = contributors.get(instance);
      if (before && before !== native) return;
      contributors.set(instance, native);
      yield "projection";
    }
    let preferred: IdentityRecord | undefined;
    for (const row of this.#leaves.get(canonical) ?? []) {
      if (
        row.canonicalRoot === canonical &&
        (!preferred || this.#recordedOwnerOrder(row, preferred) < 0)
      ) preferred = row;
      yield "projection";
    }
    for (const row of rows) {
      if (!preferred || this.#recordedOwnerOrder(row, preferred) < 0) {
        preferred = row;
      }
      yield "projection";
    }
    const r = preferred!;
    if (!r.canonicalRoot) return;
    return this.#topologyFor(directory, r, r.canonicalRoot, r.repoID);
  }

  #topologyFor(
    directory: string,
    owner: IdentityRecord,
    root: string,
    repoID: string,
  ): ProjectTopology {
    const group = this.#groups.get(root);
    const parent = group?.anchor ?? root;
    return {
      repoID,
      group: group?.key ?? `repo:${repoID}`,
      ...this.#nativeTopology(owner),
      canonicalRoot: parent,
      leafDirectory: directory,
      ...(parent === directory || parent === UNKNOWN_REPOSITORY
        ? {}
        : { parentDirectory: parent }),
    };
  }

  #recordedOwnerOrder(a: IdentityRecord, b: IdentityRecord): number {
    return Number(a.source === gitSource) - Number(b.source === gitSource) ||
      Number(!a.canonicalRoot) - Number(!b.canonicalRoot) ||
      (a.repoID < b.repoID ? -1 : a.repoID > b.repoID ? 1 : 0) ||
      this.#ownerOrder(a, b);
  }
  #ownerOrder(a: IdentityRecord, b: IdentityRecord): number {
    const [left] = this.#contributor(a.source),
      [right] = this.#contributor(b.source);
    return Number(right === this.legacyInstance) -
        Number(left === this.legacyInstance) ||
      left.localeCompare(right) || a.repoID.localeCompare(b.repoID) ||
      a.source.localeCompare(b.source);
  }
  #nativeTopology(row: IdentityRecord): Pick<ProjectTopology, "nativeGroup"> {
    const [instance] = this.#contributor(row.source);
    return instance === this.legacyInstance ? {} : {
      nativeGroup: `instance:${nativeProjectKey(instance, row.repoID)}`,
    };
  }
  owner(directory: string): string | undefined {
    const root = this.topology(directory)?.canonicalRoot ?? directory;
    return this.#remotes.get(root)?.owner;
  }
  /** A persisted remote group may have been learned before its order write. */
  grouped(directory: string): boolean {
    return remoteProjectGroup(this.topology(directory)) !== undefined;
  }
  successor(directory: string): string | undefined {
    return this.#successors.get(directory);
  }
  *#resolveSuccessors(
    departures: ReadonlyMap<string, string>,
    anchors: ReadonlyMap<string, string>,
  ): Preparation<Map<string, string>> {
    const successors = new Map<string, string>();
    for (const [repository, remote] of departures) {
      const anchor = anchors.get(remote);
      if (anchor && anchor !== repository) successors.set(repository, anchor);
      yield "projection";
    }
    return successors;
  }
  /** A standalone root needs positive Git evidence to leave an existing alias. */
  separates(directory: string, previousRoot: string): boolean {
    return this.availability(directory) === "present" &&
      this.#remotes.has(directory) && this.#remotes.has(previousRoot) &&
      (this.#remotes.get(directory)!.remote === null ||
        !this.compatibleRemote(directory, previousRoot));
  }
  compatibleRemote(directory: string, previousRoot: string): boolean {
    const current = this.#remotes.get(directory),
      previous = this.#remotes.get(previousRoot);
    return !current || !previous || current.remote === previous.remote;
  }
  availability(directory: string): CheckoutRecord["availability"] | undefined {
    const rows = this.#leaves.get(directory);
    return rows?.some((r) => r.availability === "present")
      ? "present"
      : rows?.every((r) => r.availability === "removed")
      ? "removed"
      : rows?.length
      ? "unknown"
      : undefined;
  }
  memberships(directory: string) {
    return (this.#leaves.get(directory) ?? []).filter((r) =>
      r.source !== gitSource
    ).map((r) => ({
      source: this.#contributor(r.source)[1],
      repoID: r.repoID,
      directory: r.scope,
      leafDirectory: r.leafDirectory,
      availability: r.availability,
      kind: r.kind,
      inventory: r.inventory,
    }));
  }
  /** Unknown, stale and missing membership never prove retirement. */
  retired(directory: string): boolean {
    const rows = this.#leaves.get(directory);
    return !!rows?.length &&
      rows.every((r) =>
        r.inventory === "current" && r.availability === "removed"
      );
  }
  archived(directory: string): boolean {
    const rows = this.#leaves.get(directory);
    return !!rows?.length &&
      rows.every((r) =>
        (r.kind === "worktree" || r.repository === UNKNOWN_REPOSITORY ||
          this.topology(directory)?.parentDirectory !== undefined &&
            this.#groups.has(directory)) &&
        r.inventory === "current" && r.availability === "removed"
      );
  }
  topologies(): ProjectTopology[] {
    return [...this.topologySteps()].filter((row): row is ProjectTopology =>
      !!row
    );
  }
  *topologySteps(): Generator<ProjectTopology | undefined, void, void> {
    for (const directory of this.#leaves.keys()) {
      const work = this.#prepareTopology(directory);
      let step = work.next();
      while (!step.done) {
        yield;
        step = work.next();
      }
      yield step.value;
    }
  }
}

/**
 * A present checkout's own Git names its repository. A removed checkout keeps
 * its recorded repository; else retained Git registration, then OTK's stored
 * affiliation records, then `<repo>.<name>` naming of an existing repository.
 */
function* recordedRepository(
  own: readonly CheckoutRecord[],
  hasOtherLeaf: () => boolean,
  fact: NonNullable<ProjectIdentityFact["repository"]>,
): Preparation<string> {
  if (fact.present && fact.root) return fact.root;
  // Null denotes conflicting claims. Do not accidentally turn it back into a
  // sole claim when a third row repeats one of the earlier values.
  const sole = (before: string | null | undefined, value: string) =>
    before === undefined || before === value ? value : null;
  let recorded: string | null | undefined, claimed: string | null | undefined;
  for (const r of own) {
    if (r.repository && r.repository !== UNKNOWN_REPOSITORY) {
      recorded = sole(recorded, r.repository);
    }
    if (r.canonicalRoot && r.canonicalRoot !== fact.checkout) {
      claimed = sole(claimed, r.canonicalRoot);
    }
    yield "git-evidence";
  }
  if (recorded) return recorded;
  if (fact.evidence === "worktree-metadata" && fact.root) return fact.root;
  if (claimed) return claimed;
  if (hasOtherLeaf()) return fact.checkout;
  if (fact.evidence === "name" && fact.root) return fact.root;
  return UNKNOWN_REPOSITORY;
}
