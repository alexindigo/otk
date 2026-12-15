// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ProjectEvidence,
  ProjectEvidenceRequest,
  ProjectIdentityFact,
  ProjectSeed,
} from "@otk/harness";
import { basename, dirname } from "@std/path";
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

export interface IdentityChange {
  repos: ReadonlySet<string>;
  directories: ReadonlySet<string>;
}
const unchanged = (): IdentityChange => ({
  repos: new Set(),
  directories: new Set(),
});
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((v) => b.has(v));
interface IdentityRecord extends CheckoutRecord {
  /** Live coverage cannot survive restart as authority for absence. */
  inventory: "current" | "unknown";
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
  inventory: ProjectIdentityFact["inventory"],
): CheckoutRecord["availability"] {
  if (inventory === undefined || !record.proven) return "unknown";
  if (inventory.some((row) => row.directory === record.leafDirectory)) {
    return "present";
  }
  return record.kind === "worktree" ? "removed" : "unknown";
}
/** Sole owner of native repository membership and historical checkout boundaries. */
export class ProjectIdentity {
  #revision = 0;
  get revision(): number {
    return this.#revision;
  }
  #records = new Map<string, IdentityRecord>();
  #scopes = new Map<string, IdentityRecord[]>();
  #leaves = new Map<string, IdentityRecord[]>();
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
      this.#records.set(key(r), {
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
    const { groups, anchors } = this.#remoteGroups(
      this.#records,
      this.#sources,
      this.#current,
      this.#remotes,
    );
    this.#groups = groups;
    this.#activeAnchors = anchors;
    this.#departures = new Map(
      history?.departures?.().map((r) => [r.repository, r.remote]),
    );
    this.#successors = this.#resolveSuccessors(this.#departures, anchors);
    this.#index();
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
        const parts = JSON.parse(source.slice(instanceSourcePrefix.length));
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
    const rows = [...this.#records.values()].filter((r) =>
      this.#sources.has(r.source) && r.repoID === repoID &&
      this.#contributor(r.source)[0] === instance
    );
    if (!rows.length || new Set(rows.map((r) => r.source)).size !== 1) {
      return unchanged();
    }
    const previous = rows.find((r) => r.scope === directory);
    if (
      previous &&
      (recordedRoot === undefined || previous.leafDirectory === recordedRoot)
    ) return unchanged();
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
    return this.#accept(
      records,
      this.#sources,
      this.#current,
      this.#authoritative,
    );
  }
  learn(
    seeds: readonly ProjectSeed[],
    instance = this.legacyInstance,
  ): IdentityChange {
    const records = new Map(this.#records);
    const current = new Map(this.#current);
    const reported = new Map<string, Set<string>>();
    for (const seed of seeds) {
      for (const fact of seed.identities ?? []) {
        const scope = JSON.stringify([
          this.#source(instance, fact.source),
          seed.directory,
        ]);
        const owners = reported.get(scope) ?? new Set<string>();
        owners.add(fact.repoID);
        reported.set(scope, owners);
      }
    }
    // A positive grouped native population can prove an ownership revision.
    // Mere inventory disappearance cannot: empty/unavailable facts retain history.
    for (const [scope, owners] of reported) current.set(scope, owners);
    const sources = new Set(
      seeds.flatMap((seed) =>
        seed.identities?.map((fact) => this.#source(instance, fact.source)) ??
          []
      ),
    );
    const selected = new Set(
      [...this.#sources].filter((source) =>
        source === gitSource || !sources.size ||
        this.#contributor(source)[0] !== instance
      ),
    );
    for (const source of sources) selected.add(source);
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
      if (JSON.stringify(before) === JSON.stringify(r)) return;
      records.set(k, r);
    };
    const evidence = new Map<
      string,
      NonNullable<ProjectIdentityFact["repository"]>
    >();
    for (const seed of seeds) {
      const facts = seed.identities ??
        (seed.topology &&
            ![...records.values()].some((r) =>
              r.scope === seed.directory &&
              this.#contributor(r.source)[0] === instance &&
              r.source !== this.#source(instance, "injected")
            )
          ? [{
            source: "injected",
            repoID: seed.topology.repoID,
            canonicalRoot: seed.topology.canonicalRoot,
            recordedRoot: seed.topology.leafDirectory,
          }]
          : []);
      for (const fact of facts) {
        const source = this.#source(instance, fact.source);
        selected.add(source);
        const same = [...records.values()].filter((r) =>
          r.source === source && r.repoID === fact.repoID
        );
        const canonicalRoot = fact.canonicalRoot ?? same[0]?.canonicalRoot ??
          "";
        // Canonical relocation and pruning update facts, never discard affiliation.
        for (const r of same) {
          const kind = fact.inventory?.find((i) =>
            i.directory === r.leafDirectory
          )?.kind ?? r.kind;
          put({
            ...r,
            canonicalRoot,
            kind,
            inventory: fact.inventory === undefined ? "unknown" : "current",
            availability: availability({ ...r, kind }, fact.inventory),
          });
        }
        const previous = records.get(
          key({
            source,
            repoID: fact.repoID,
            scope: seed.directory,
          }),
        );
        const roots = [
          ...fact.inventory?.map((r) => r.directory) ?? [],
          ...fact.historicalRoots ?? [],
          ...same.filter((r) => r.proven).map((r) => r.leafDirectory),
          ...(canonicalRoot ? [canonicalRoot] : []),
        ];
        const root = fact.recordedRoot ??
          (previous?.proven ? previous.leafDirectory : undefined) ??
          roots.filter((r) =>
            fact.recordedRoot === null
              ? r === seed.directory
              : within(seed.directory, r)
          ).sort((a, b) => b.length - a.length)[0] ??
          ((fact.repository?.evidence === "worktree-metadata" ||
              fact.repository?.evidence === "name") &&
              within(seed.directory, fact.repository.checkout)
            ? fact.repository.checkout
            : undefined);
        const leafDirectory = root ?? seed.directory;
        const registered = fact.inventory?.find((r) =>
          r.directory === leafDirectory
        );
        const proven = root !== undefined;
        const kind = registered?.kind ??
          same.find((r) => r.leafDirectory === leafDirectory)?.kind ??
          (leafDirectory === canonicalRoot ? "checkout" : "unknown");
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
            fact.inventory,
          ),
        });
        if (fact.repository?.checkout === leafDirectory) {
          evidence.set(leafDirectory, fact.repository);
        }
      }
      // Legacy null means loss of inventory, not loss of a durable native edge.
      if (seed.topology === null && !seed.identities) {
        for (const r of records.values()) {
          if (
            r.scope === seed.directory &&
            this.#contributor(r.source)[0] === instance
          ) {
            put({
              ...r,
              availability: "unknown",
              inventory: "unknown",
            });
          }
        }
      }
    }
    const owner = (r: IdentityRecord) =>
      r.source !== gitSource && this.#contributor(r.source)[0] === instance;
    const remotes = this.#applyEvidence(records, evidence.values(), owner);
    return this.#accept(
      records,
      selected,
      current,
      this.#authoritative || reported.size > 0,
      remotes,
    );
  }
  evidenceRequest(
    directory: string,
    roster: readonly string[],
  ): ProjectEvidenceRequest {
    const rows = this.#leaves.get(directory) ?? this.#scopes.get(directory) ??
      [];
    const canonicals = new Set(
      rows.flatMap((r) =>
        r.source !== gitSource && r.canonicalRoot ? [r.canonicalRoot] : []
      ),
    );
    const candidates = new Set([
      ...canonicals,
      ...rows.flatMap((r) =>
        r.repository && r.repository !== UNKNOWN_REPOSITORY
          ? [r.repository]
          : []
      ),
      ...roster.filter((root) =>
        dirname(root) === dirname(directory) &&
        basename(directory).startsWith(basename(root) + ".")
      ),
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
    { directory, repository }: ProjectEvidence,
  ): IdentityChange {
    if (repository === undefined) return unchanged();
    const records = new Map(this.#records);
    const sources = new Set(this.#sources);
    const current = (r: IdentityRecord) => {
      const owners = this.#current.get(JSON.stringify([r.source, r.scope]));
      return sources.has(r.source) && (!owners || owners.has(r.repoID));
    };
    if (repository === null) {
      const previous = this.#remotes.get(directory);
      if (!previous || previous.remote === null) return unchanged();
      const remotes = new Map(this.#remotes);
      remotes.set(directory, {
        repository: directory,
        remote: null,
        firstSeen: previous.firstSeen,
        readAt: Date.now(),
      });
      return this.#accept(
        records,
        sources,
        this.#current,
        this.#authoritative,
        remotes,
      );
    }
    const { checkout } = repository;
    if (
      repository.present &&
      ![...records.values()].some((r) =>
        current(r) && r.leafDirectory === checkout
      )
    ) {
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
      sources.add(gitSource);
      records.set(key(record), record);
    }
    if (
      checkout !== directory && (repository.evidence === "worktree-metadata" ||
        repository.evidence === "name")
    ) {
      for (const [k, r] of records) {
        if (current(r) && !r.proven && r.scope === directory) {
          records.set(k, { ...r, leafDirectory: checkout, proven: true });
        }
      }
    }
    const remotes = this.#applyEvidence(records, [repository], current);
    return this.#accept(
      records,
      sources,
      this.#current,
      this.#authoritative,
      remotes,
    );
  }
  #applyEvidence(
    records: Map<string, IdentityRecord>,
    evidence: Iterable<NonNullable<ProjectIdentityFact["repository"]>>,
    accept: (row: IdentityRecord) => boolean,
  ): Map<string, CheckoutRemote> {
    const facts = [...evidence];
    const owned = [...records.values()].filter(accept);
    for (const fact of facts) {
      const { checkout } = fact;
      const repository = recordedRepository(owned, checkout, fact);
      for (const r of owned) {
        if (r.leafDirectory !== checkout) continue;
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
        if (JSON.stringify(r) !== JSON.stringify(next)) {
          records.set(key(r), next);
        }
      }
    }
    const remotes = new Map(this.#remotes);
    const now = Date.now();
    for (const { present, root, remote } of facts) {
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
  #accept(
    records: Map<string, IdentityRecord>,
    sources: ReadonlySet<string>,
    current: Map<string, ReadonlySet<string>>,
    authoritative: boolean,
    remotes = this.#remotes,
  ): IdentityChange {
    const repos = new Set<string>(), directories = new Set<string>();
    const changed = [...records].filter(([k, r]) =>
      JSON.stringify(this.#records.get(k)) !== JSON.stringify(r)
    );
    const sourceChanged = !sameSet(this.#sources, sources);
    const scopeChanges = [...current].filter(([scope, owners]) =>
      !this.#current.has(scope) || !sameSet(this.#current.get(scope)!, owners)
    );
    const affectedScopes = new Set(scopeChanges.map(([scope]) => scope));
    const affectedRecords = new Set(changed.map(([k]) => k));
    const remoteUpdates = [...remotes.values()].filter((remote) => {
      const before = this.#remotes.get(remote.repository);
      return !before || before.remote !== remote.remote ||
        before.owner !== remote.owner || before.readAt !== remote.readAt;
    });
    if (
      !changed.length && !scopeChanges.length && !sourceChanged &&
      authoritative === this.#authoritative && !remoteUpdates.length
    ) return unchanged();
    const { groups, anchors } = this.#remoteGroups(
      records,
      sources,
      current,
      remotes,
    );
    const targetChanges = new Set<string>();
    const departures = new Map(this.#departures);
    for (const [remote, previous] of this.#activeAnchors) {
      const anchor = anchors.get(remote);
      if (anchor && anchor !== previous) departures.set(previous, remote);
    }
    for (const [repository, remote] of departures) {
      if (anchors.get(remote) === repository) departures.delete(repository);
    }
    const successors = this.#resolveSuccessors(departures, anchors);
    for (
      const repository of new Set([
        ...successors.keys(),
        ...this.#successors.keys(),
      ])
    ) {
      if (successors.get(repository) !== this.#successors.get(repository)) {
        targetChanges.add(repository);
      }
    }
    for (const [repository, group] of this.#groups) {
      const next = groups.get(repository);
      if (
        !next || next.key !== group.key || next.anchor !== group.anchor ||
        !sameSet(next.members, group.members)
      ) targetChanges.add(repository);
    }
    for (const repository of groups.keys()) {
      if (!this.#groups.has(repository)) targetChanges.add(repository);
    }
    for (const remote of remoteUpdates) {
      const previous = this.#remotes.get(remote.repository);
      if (
        previous?.remote !== remote.remote || previous?.owner !== remote.owner
      ) {
        targetChanges.add(remote.repository);
      }
    }
    const anchorUpdates = [...anchors].flatMap(([remote, repository]) =>
      this.#anchors.get(remote) === repository ? [] : [{ remote, repository }]
    );
    for (const directory of targetChanges) directories.add(directory);
    for (const r of [...this.#records.values(), ...records.values()]) {
      if (
        !sourceChanged && !affectedRecords.has(key(r)) &&
        !(r.repository && targetChanges.has(r.repository)) &&
        !affectedScopes.has(JSON.stringify([r.source, r.scope]))
      ) continue;
      repos.add(nativeProjectKey(this.#contributor(r.source)[0], r.repoID));
      for (const directory of [r.scope, r.leafDirectory, r.canonicalRoot]) {
        if (directory) directories.add(directory);
      }
    }
    this.history?.save(
      changed.map(([, row]) => row),
      authoritative
        ? {
          sources: [...sources],
          scopes: scopeChanges.map(([k, owners]) => {
            const [source, scope] = JSON.parse(k);
            return { source, scope, owners: [...owners] };
          }),
        }
        : undefined,
      remoteUpdates,
      anchorUpdates,
      departures.size !== this.#departures.size ||
        [...departures].some(([repo, remote]) =>
          this.#departures.get(repo) !== remote
        )
        ? [...departures].map(([repository, remote]) => ({
          repository,
          remote,
        }))
        : undefined,
    );
    this.#records = records;
    this.#sources = new Set(sources);
    this.#current = current;
    this.#authoritative = authoritative;
    this.#remotes = remotes;
    this.#groups = groups;
    this.#activeAnchors = anchors;
    this.#departures = departures;
    for (const { remote, repository } of anchorUpdates) {
      this.#anchors.set(remote, repository);
    }
    this.#successors = successors;
    if (!repos.size && !directories.size) return unchanged();
    this.#revision++;
    this.#index();
    this.#publish(directories);
    return { repos, directories };
  }
  #index(): void {
    this.#scopes.clear();
    this.#leaves.clear();
    for (const r of this.#records.values()) {
      if (!this.#sources.has(r.source)) continue;
      const owners = this.#current.get(JSON.stringify([r.source, r.scope]));
      if (owners && !owners.has(r.repoID)) continue;
      for (
        const [map, id] of [[this.#scopes, r.scope], [
          this.#leaves,
          r.leafDirectory,
        ]] as const
      ) {
        const rows = map.get(id) ?? [];
        rows.push(r);
        map.set(id, rows);
      }
    }
  }
  /** Remote equivalence comes only from recorded Git evidence, never native IDs. */
  #remoteGroups(
    records: ReadonlyMap<string, IdentityRecord>,
    sources: ReadonlySet<string>,
    current: ReadonlyMap<string, ReadonlySet<string>>,
    remotes: ReadonlyMap<string, CheckoutRemote>,
  ): { groups: Map<string, RemoteGroup>; anchors: Map<string, string> } {
    const repositories = new Map<string, Set<string>>();
    const canonicals = new Set<string>();
    const presence = new Map<string, boolean>();
    for (const r of records.values()) {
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
      const previous = this.#anchors.get(key);
      if (members.size < 2 && !previous) continue;
      const ordered = [...members].sort((a, b) =>
        remotes.get(a)!.firstSeen - remotes.get(b)!.firstSeen || pathOrder(a, b)
      );
      const live = ordered.filter((r) => presence.get(r) !== true);
      const options = live.length ? live : ordered;
      const anchor = previous && members.has(previous) &&
          (presence.get(previous) !== true || live.length === 0)
        ? previous
        : (!previous
          ? options.find((root) => canonicals.has(root))
          : undefined) ?? options[0];
      anchors.set(key, anchor);
      if (members.size > 1) {
        const group = { key, anchor, members };
        for (const repository of members) groups.set(repository, group);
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
    const rows = this.#leaves.get(directory) ?? [];
    const repositories = new Set(
      rows.flatMap((r) => r.repository === undefined ? [] : [r.repository]),
    );
    if (repositories.size === 1) {
      // A recorded repository outranks native project claims about this path.
      const root = [...repositories][0];
      const owners = root === UNKNOWN_REPOSITORY
        ? rows
        : this.#leaves.get(root)?.length
        ? this.#leaves.get(root)!
        : rows;
      const owner = [...owners].sort((a, b) =>
        Number(a.source === gitSource) - Number(b.source === gitSource) ||
        Number(!a.canonicalRoot) - Number(!b.canonicalRoot) ||
        (a.repoID < b.repoID ? -1 : a.repoID > b.repoID ? 1 : 0) ||
        this.#ownerOrder(a, b)
      )[0];
      const repoID = owner.canonicalRoot ? owner.repoID : gitID(root);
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
    // Independent contributors may describe the same checkout, but an
    // ambiguous native parent is not proof to merge physical directories.
    if (!rows.length || new Set(rows.map((r) => r.canonicalRoot)).size !== 1) {
      return;
    }
    const contributors = new Map<string, string>();
    for (const row of rows) {
      const instance = this.#contributor(row.source)[0];
      const native = nativeProjectKey(row.source, row.repoID);
      const before = contributors.get(instance);
      if (before && before !== native) return;
      contributors.set(instance, native);
    }
    const canonical = rows[0].canonicalRoot;
    const canonicalRows = this.#leaves.get(canonical);
    const r = [
      ...canonicalRows?.filter((r) => r.canonicalRoot === canonical) ?? [],
      ...rows,
    ]
      .sort((a, b) => this.#ownerOrder(a, b))[0];
    if (!r.canonicalRoot) return;
    return {
      repoID: r.repoID,
      group: `repo:${r.repoID}`,
      ...this.#nativeTopology(r),
      canonicalRoot: r.canonicalRoot,
      leafDirectory: directory,
      ...(directory === r.canonicalRoot
        ? {}
        : { parentDirectory: r.canonicalRoot }),
    };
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
  #resolveSuccessors(
    departures: ReadonlyMap<string, string>,
    anchors: ReadonlyMap<string, string>,
  ): Map<string, string> {
    const successors = new Map<string, string>();
    for (const [repository, remote] of departures) {
      const anchor = anchors.get(remote);
      if (anchor && anchor !== repository) successors.set(repository, anchor);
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
    return [...this.#leaves.keys()].flatMap((directory) =>
      this.topology(directory) ?? []
    );
  }
}

/**
 * A present checkout's own Git names its repository. A removed checkout keeps
 * its recorded repository; else retained Git registration, then OTK's stored
 * affiliation records, then `<repo>.<name>` naming of an existing repository.
 */
function recordedRepository(
  rows: readonly CheckoutRecord[],
  checkout: string,
  fact: NonNullable<ProjectIdentityFact["repository"]>,
): string {
  if (fact.present && fact.root) return fact.root;
  const sole = (values: (string | undefined)[]) => {
    const set = new Set(values.filter((v): v is string => !!v));
    return set.size === 1 ? [...set][0] : undefined;
  };
  const own = rows.filter((r) => r.leafDirectory === checkout);
  const recorded = sole(
    own.map((r) =>
      r.repository === UNKNOWN_REPOSITORY ? undefined : r.repository
    ),
  );
  if (recorded) return recorded;
  if (fact.evidence === "worktree-metadata" && fact.root) return fact.root;
  const claimed = sole(
    own.map((r) => r.canonicalRoot === checkout ? undefined : r.canonicalRoot),
  );
  if (claimed) return claimed;
  if (
    rows.some((r) =>
      r.leafDirectory !== checkout &&
      (r.canonicalRoot === checkout || r.repository === checkout)
    )
  ) return checkout;
  if (fact.evidence === "name" && fact.root) return fact.root;
  return UNKNOWN_REPOSITORY;
}
