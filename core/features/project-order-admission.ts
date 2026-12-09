// SPDX-License-Identifier: LGPL-3.0-only
import { UNKNOWN_REPOSITORY } from "@otk/protocol";
import { runServingTurn } from "@otk/harness";
import type { CheckoutWrite, ProjectOrderStore, StoreWrite } from "@otk/store";
import type {
  ProjectIdentity,
  ProjectRankEvidence,
} from "../index/project-identity.ts";

export type ProjectOrderIdentity =
  & Pick<ProjectIdentity, "topology" | "retired">
  & Partial<
    Pick<
      ProjectIdentity,
      "grouped" | "successor" | "separates" | "compatibleRemote"
    >
  >;

type OrderTopology = Pick<
  NonNullable<ReturnType<ProjectIdentity["topology"]>>,
  "canonicalRoot" | "nativeGroup" | "repoID"
>;
type OrderIdentity = Omit<ProjectOrderIdentity, "topology"> & {
  topology(directory: string): OrderTopology | undefined;
};

type DirectoryEvidence = {
  readonly directory: string;
  readonly topology?: OrderTopology;
  readonly grouped?: boolean;
  readonly successor?: string;
  readonly retired: boolean;
};
type DirectoryPair = readonly [directory: string, previousRoot: string];
type PairEvidence = {
  readonly pair: DirectoryPair;
  readonly separates?: boolean;
  readonly compatibleRemote?: boolean;
};
type ProjectOrderEvidence = {
  readonly directories: readonly DirectoryEvidence[];
  readonly pairs: readonly PairEvidence[];
} | { readonly completeIdentity: readonly ProjectRankEvidence[] };

/** Rank uses a complete prepared identity view rather than generating one
 * comparison for every pair of stored aliases. Each yielded step is bounded. */
export async function prepareProjectOrderEvidence(
  preview: NonNullable<ReturnType<ProjectIdentity["previewPreparedLearn"]>>,
  current: () => boolean,
  yieldToIO?: () => Promise<void>,
  startSlice?: () => () => void,
): Promise<ProjectOrderEvidence | undefined> {
  const work = preview.rankEvidence();
  const active = () => current() && preview.current();
  while (active()) {
    const slice = await runServingTurn(function prepareRankSlice() {
      if (!active()) return;
      const endSlice = startSlice?.();
      const deadline = performance.now() + 4;
      try {
        for (let i = 0; i < 128; i++) {
          const step = work.next();
          if (step.done) return { completeIdentity: step.value };
          if (performance.now() >= deadline) break;
        }
        return "more" as const;
      } finally {
        endSlice?.();
      }
    });
    if (slice !== "more") return slice;
    await yieldToIO?.();
  }
}

export type ProjectOrderAdmissionOrder = {
  /** Index-only directories, in index observation order after planned paths. */
  readonly firstObserved: readonly string[];
};

export type ProjectOrderAdmission = {
  readonly user: string;
  readonly replay: boolean;
  readonly directories: readonly string[];
  readonly order?: ProjectOrderAdmissionOrder;
  readonly revised: readonly string[];
  readonly evidence: ProjectOrderEvidence;
  readonly checkout?: CheckoutWrite;
};

/** Caller budgets the steps and fences the identity generation across yields.
 * Seeds must include durable aliases and legacy paths as well as input paths.
 * Pair verdicts come from their owner; don't scan all path pairs in serving work.
 */
export function* gatherProjectOrderEvidence(
  identity: ProjectOrderIdentity,
  seeds: Iterable<string>,
  pairs: Iterable<DirectoryPair> = [],
): Generator<void, ProjectOrderEvidence, void> {
  const pending = new Set<string>();
  for (const directory of seeds) {
    pending.add(directory);
    yield;
  }
  const directories: DirectoryEvidence[] = [];
  // Set iteration also visits roots discovered while reading a path.
  for (const directory of pending) {
    const topology = identity.topology(directory);
    const successor = identity.successor?.(directory);
    for (const root of [topology?.canonicalRoot, successor]) {
      if (root && root !== UNKNOWN_REPOSITORY) pending.add(root);
    }
    directories.push({
      directory,
      topology: topology && {
        canonicalRoot: topology.canonicalRoot,
        nativeGroup: topology.nativeGroup,
        repoID: topology.repoID,
      },
      grouped: identity.grouped?.(directory),
      successor,
      retired: identity.retired(directory),
    });
    yield;
  }
  const relationships: PairEvidence[] = [];
  for (const [directory, previousRoot] of pairs) {
    relationships.push({
      pair: [directory, previousRoot],
      separates: identity.separates?.(directory, previousRoot),
      compatibleRemote: identity.compatibleRemote?.(directory, previousRoot),
    });
    yield;
  }
  return { directories, pairs: relationships };
}

function readProjectOrderEvidence(
  evidence: ProjectOrderEvidence,
): OrderIdentity {
  if ("completeIdentity" in evidence) {
    const byPath = new Map(
      evidence.completeIdentity.map((row) => [row.directory, row]),
    );
    const compatibleRemote = function compatibleRemote(
      directory: string,
      previous: string,
    ): boolean {
      const a = byPath.get(directory)?.remote;
      const b = byPath.get(previous)?.remote;
      return a === undefined || b === undefined || a === b;
    };
    return {
      topology: (d) => byPath.get(d)?.topology,
      grouped: (d) => byPath.get(d)?.grouped ?? false,
      successor: (d) => byPath.get(d)?.successor,
      retired: (d) => byPath.get(d)?.retired ?? false,
      compatibleRemote,
      separates(directory, previous) {
        const next = byPath.get(directory);
        return next?.present === true && next.remote !== undefined &&
          byPath.get(previous)?.remote !== undefined &&
          (next.remote === null || !compatibleRemote(directory, previous));
      },
    };
  }
  const directories = new Map(
    evidence.directories.map((d) => [d.directory, d]),
  );
  const pairs = new Map(evidence.pairs.map((p) => [JSON.stringify(p.pair), p]));
  function directoryFact(directory: string): DirectoryEvidence {
    const fact = directories.get(directory);
    if (!fact) throw new Error("Missing project order directory evidence");
    return fact;
  }
  function pairFact(directory: string, previousRoot: string): PairEvidence {
    const fact = pairs.get(JSON.stringify([directory, previousRoot]));
    if (!fact) throw new Error("Missing project order pair evidence");
    return fact;
  }
  return {
    topology: (d) => directoryFact(d).topology,
    grouped: (d) => directoryFact(d).grouped ?? false,
    successor: (d) => directoryFact(d).successor,
    retired: (d) => directoryFact(d).retired,
    separates: (d, root) => pairFact(d, root).separates ?? false,
    compatibleRemote: (d, root) => pairFact(d, root).compatibleRemote !== false,
  };
}

export function admittedDirectories(
  store: ProjectOrderStore,
  user: string,
): Set<string> {
  return new Set(store.list(user).flatMap((row) => row.directories));
}

type AdmissionWork = {
  legacy: ReturnType<ProjectOrderStore["legacy"]>;
  added: string[];
  updates: string[];
};

export function planProjectOrderAdmission(
  store: ProjectOrderStore,
  identity: OrderIdentity,
  user: string,
  replay: boolean,
  admitted: ReadonlySet<string>,
  directories: Iterable<string>,
  revised: Iterable<string>,
  order?: ProjectOrderAdmissionOrder,
): AdmissionWork | undefined {
  const legacy = replay ? store.legacy(user) : [];
  const candidates = new Set<string>();
  for (const directory of directories) {
    if (!admitted.has(directory)) candidates.add(directory);
  }
  const observed: string[] = [];
  for (const directory of order?.firstObserved ?? []) {
    if (candidates.delete(directory)) observed.push(directory);
  }
  const added = [...candidates].sort().concat(observed);
  // Identity can commit independently of order. Replay both current groups
  // and departing anchors, which may no longer be grouped at all.
  const recovered = replay
    ? [...admitted].filter((d) =>
      identity.grouped?.(d) || identity.successor?.(d)
    )
    : [];
  const updates = [...new Set([...recovered, ...revised])].filter((dir) =>
    admitted.has(dir) && identity.topology(dir)
  ).sort();
  if (legacy.length || added.length || updates.length) {
    return { legacy, added, updates };
  }
}

/** Named worker handler. Re-read legacy/rank/aliases in the supplied write. */
export function writeProjectOrderAdmission(
  store: ProjectOrderStore,
  tx: StoreWrite,
  { user, replay, directories, revised, evidence, order }:
    ProjectOrderAdmission,
): undefined {
  const identity = readProjectOrderEvidence(evidence);
  const work = planProjectOrderAdmission(
    store,
    identity,
    user,
    replay,
    admittedDirectories(store, user),
    directories,
    revised,
    order,
  );
  if (work) applyProjectOrderAdmission(store, tx, identity, user, work);
}

function nativeRepository(topology: OrderTopology | undefined) {
  return topology?.nativeGroup ?? topology?.repoID;
}

/** Shared rank/alias mutation; policy merges still come from the same store. */
export function applyProjectOrderAdmission(
  store: ProjectOrderStore,
  tx: StoreWrite,
  identity: OrderIdentity,
  user: string,
  { legacy, added, updates }: AdmissionWork,
): void {
  for (const { directory } of legacy) {
    resolveProject(store, tx, identity, user, directory);
  }
  if (legacy.length) store.dropLegacy(user, tx);
  // First give an existing ID its new root. A departing former anchor can
  // then split without moving the surviving group's saved slot.
  for (const directory of updates) {
    const root = identity.successor?.(directory) ??
      identity.topology(directory)?.canonicalRoot;
    const id = store.alias(user, directory);
    if (
      !root || root === directory || root === UNKNOWN_REPOSITORY ||
      !id || store.alias(user, root) !== id
    ) continue;
    if (store.list(user).find((p) => p.id === id)?.root !== directory) continue;
    store.reroot(user, id, root, tx, nativeRepository(identity.topology(root)));
  }
  for (const directory of updates) {
    const topology = identity.topology(directory);
    const id = store.alias(user, directory);
    if (topology?.canonicalRoot === directory && id) {
      const previous = store.list(user).find((p) => p.id === id)!;
      if (
        previous.root !== directory &&
        (identity.separates?.(directory, previous.root) ||
          identity.successor?.(directory) === previous.root &&
            identity.compatibleRemote?.(directory, previous.root) === false)
      ) {
        const newID = store.split(
          user,
          directory,
          id,
          tx,
          nativeRepository(topology),
        );
        for (const alias of previous.directories) {
          if (
            alias !== directory &&
            identity.topology(alias)?.canonicalRoot === directory
          ) {
            store.attach(user, alias, newID, tx);
          }
        }
      } else {
        store.rememberRepository(
          user,
          directory,
          nativeRepository(topology)!,
          tx,
        );
      }
    }
  }
  // Move former roots first so their whole alias list moves in saved order.
  const roots = new Set(store.list(user).map((p) => p.root));
  for (const directory of updates) {
    if (roots.has(directory)) {
      reparentProject(store, tx, identity, user, directory);
    }
  }
  for (const directory of updates) {
    reparentProject(store, tx, identity, user, directory);
  }
  for (const directory of added) {
    resolveProject(store, tx, identity, user, directory);
  }
}

function resolveProject(
  store: ProjectOrderStore,
  tx: StoreWrite,
  identity: OrderIdentity,
  user: string,
  directory: string,
  parents = new Set<string>(),
): string {
  const known = store.alias(user, directory);
  if (known) return known;
  const topology = identity.topology(directory);
  const root = topology?.canonicalRoot;
  if (
    root && root !== UNKNOWN_REPOSITORY && root !== directory &&
    !parents.has(root)
  ) {
    parents.add(directory);
    const id = resolveProject(store, tx, identity, user, root, parents);
    store.attach(user, directory, id, tx);
    return id;
  }
  const repo = root === directory ? nativeRepository(topology) : undefined;
  if (repo) {
    const retired = store.list(user).filter((candidate) => {
      if (candidate.repo !== repo) return false;
      if (identity.compatibleRemote?.(directory, candidate.root) === false) {
        return false;
      }
      return candidate.directories.every((alias) => identity.retired(alias));
    });
    if (retired.length === 1) {
      const id = retired[0].id;
      store.attach(user, directory, id, tx);
      store.reroot(user, id, directory, tx);
      return id;
    }
  }
  return store.create(user, directory, repo, tx);
}

function reparentProject(
  store: ProjectOrderStore,
  tx: StoreWrite,
  identity: OrderIdentity,
  user: string,
  directory: string,
): void {
  const id = store.alias(user, directory);
  if (!id) return;
  const root = identity.topology(directory)?.canonicalRoot;
  if (!root || root === UNKNOWN_REPOSITORY || root === directory) return;
  const before = store.list(user).find((project) => project.id === id)!;
  if (before.root === root) return;
  const target = resolveProject(store, tx, identity, user, root);
  if (id === target) return;
  for (
    const alias of before.root === directory ? before.directories : [directory]
  ) {
    // Positive evidence can redirect a former child elsewhere in the same
    // revision; only unknown or matching aliases follow the retiring root.
    const canonical = identity.topology(alias)?.canonicalRoot;
    if (canonical && canonical !== UNKNOWN_REPOSITORY && canonical !== root) {
      continue;
    }
    store.attach(user, alias, target, tx);
  }
}
