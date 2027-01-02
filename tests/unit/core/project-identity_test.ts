// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { projectTree } from "@otk/client";
import type { ProjectSeed } from "@otk/harness";
import { projectTopologyGroup } from "@otk/protocol";
import { Checkouts, checkoutsMigrations, OtkDb } from "@otk/store";
import {
  affectsRemoteGroupAnchor,
  dequeuePreparationEntry,
  dotPrefixRosterCandidates,
  durableRecordForSave,
  type IdentityPreparationPriority,
  IdentityPreparationQueue,
  type IdentityRecord,
  isAvailabilityOnlyRecordChange,
  needsDurableRecordSave,
  ProjectIdentity,
  sameIdentityRecord,
} from "../../../core/index/project-identity.ts";
import { tempDir, test } from "../../support/resources.ts";

type Evidence = NonNullable<
  NonNullable<ProjectSeed["identities"]>[number]["repository"]
>;
const UNKNOWN = "otk:unknown-repository";
/** A native that claims a removed checkout is its own, still present, project. */
function selfClaim(
  directory: string,
  repoID: string,
  repository?: Omit<Evidence, "checkout">,
): ProjectSeed {
  return {
    directory,
    sessionCount: 2,
    lastActivity: 1,
    authority: "current",
    identities: [{
      source: "native",
      repoID,
      canonicalRoot: directory,
      recordedRoot: directory,
      inventory: [{ directory, kind: "checkout" }],
      ...(repository
        ? { repository: { checkout: directory, ...repository } }
        : {}),
    }],
  };
}
const gone = (
  evidence: Evidence["evidence"],
  root: string | null = null,
) => ({ root, present: false, evidence });

const shared = { key: "github.com/org/repo", owner: "org" };
function remoteFact(
  directory: string,
  repo: string,
  remote?: Evidence["remote"],
  canonical = directory,
  root = directory,
): ProjectSeed {
  const seed = selfClaim(directory, repo, {
    root,
    remote,
    present: true,
    evidence: "git",
  });
  return {
    ...seed,
    identities: seed.identities!.map((fact) => ({
      ...fact,
      canonicalRoot: canonical,
    })),
  };
}

test("D84 remote evidence preserves native IDs and retains anchors across missing reads and restarts", async () => {
  const state = await tempDir("remote-identity-");
  const db = new OtkDb(state, [checkoutsMigrations], { busyms: 0 });
  try {
    const store = new Checkouts(db);
    const identity = new ProjectIdentity(store);
    const main = "/longer-primary", clone = "/b", linked = "/b.linked";
    identity.learn([remoteFact(clone, "clone-id", shared, main)]);
    assertEquals(identity.topology(clone)?.canonicalRoot, clone);
    assertEquals(identity.owner(clone), "org");
    const affected = identity.learn([
      remoteFact(clone, "clone-id", shared, main),
      remoteFact(main, "main-id", shared),
      remoteFact(linked, "clone-id", shared, main, clone),
      remoteFact(
        "/different",
        "main-id",
        { key: "aur.archlinux.org/repo" },
        main,
      ),
      remoteFact("/no-remote", "main-id", null, main),
    ]);
    assertEquals(identity.topology(clone), {
      repoID: "clone-id",
      group: shared.key,
      canonicalRoot: main,
      leafDirectory: clone,
      parentDirectory: main,
    });
    assertEquals(identity.topology(linked)?.parentDirectory, main);
    assertEquals(identity.topology(main)?.group, shared.key);
    assertEquals(identity.topology("/different")?.canonicalRoot, "/different");
    assertEquals(identity.owner("/different"), undefined);
    assertEquals(identity.topology("/no-remote")?.canonicalRoot, "/no-remote");
    assertEquals(
      [main, clone, linked].every((path) => affected.directories.has(path)),
      true,
    );
    identity.learn([
      remoteFact(main, "main-id"),
      remoteFact(clone, "clone-id", undefined, main),
    ]);
    assertEquals(identity.topology(clone)?.canonicalRoot, main);
    assertEquals(
      new ProjectIdentity(store).topology(clone)?.canonicalRoot,
      main,
    );
    identity.learn([selfClaim(clone, "clone-id", gone("none"))]);
    assertEquals(identity.archived(clone), true);
    identity.learn([remoteFact(clone, "clone-id", shared, main)]);
    identity.learn([selfClaim(main, "main-id", gone("none"))]);
    assertEquals(identity.archived(main), true);
    assertEquals(identity.topology(main)?.parentDirectory, clone);
    assertEquals(identity.topology(linked)?.parentDirectory, clone);
    const cold = new ProjectIdentity(store);
    const byLeaf = (identity: ProjectIdentity) =>
      Object.fromEntries(
        identity.topologies().map((t) => [t.leafDirectory, t]),
      );
    assertEquals(byLeaf(cold), byLeaf(identity));
    assertEquals(
      cold.archived(main),
      false,
      "absence is not current after restart",
    );
  } finally {
    await db.close();
  }
});

Deno.test("D84 ties use first_seen, then shortest and lexical path without changing an existing anchor", () => {
  const old = "/earliest", short = "/z", equal = "/a";
  const facts = [
    remoteFact(short, "short", shared, "/unrelated"),
    remoteFact(equal, "equal", shared, "/unrelated"),
    remoteFact(old, "old", shared, "/unrelated"),
  ];
  const fixture = (firstSeen: number) =>
    new ProjectIdentity({
      list: () => [],
      save: () => {},
      remotes: () => [
        { repository: old, remote: shared.key, firstSeen, readAt: firstSeen },
        ...[short, equal].map((repository) => ({
          repository,
          remote: shared.key,
          firstSeen: 2,
          readAt: 2,
        })),
      ],
    });
  const earliest = fixture(1);
  earliest.learn(facts);
  assertEquals(earliest.topology(equal)?.canonicalRoot, old);
  const tied = fixture(2);
  tied.learn(facts);
  assertEquals(tied.topology(old)?.canonicalRoot, equal);
  tied.learn([remoteFact("/preferred", "preferred", shared)]);
  assertEquals(tied.topology("/preferred")?.canonicalRoot, equal);
});

Deno.test("a discovered repository survives removal, restart and the native's stale self-claim", () => {
  let rows: import("@otk/store").CheckoutRecord[] = [];
  const history = { list: () => rows, save: () => {} };
  const owner = new ProjectIdentity(history);
  owner.learn([selfClaim("/repo.review", "obsolete", {
    root: "/repo",
    present: true,
    evidence: "git",
  })]);
  assertEquals(owner.topology("/repo.review")?.parentDirectory, "/repo");
  assertEquals(owner.archived("/repo.review"), false);
  rows = owner.records();
  const cold = new ProjectIdentity(history);
  // Before new evidence arrives the recorded repository already places it.
  assertEquals(cold.topology("/repo.review")?.canonicalRoot, "/repo");
  cold.learn([selfClaim("/repo.review", "obsolete")]);
  assertEquals(cold.topology("/repo.review")?.canonicalRoot, "/repo");
  // Removed and unregistered: the recorded repository is not re-derived.
  cold.learn([selfClaim("/repo.review", "obsolete", gone("none"))]);
  assertEquals(cold.topology("/repo.review")?.parentDirectory, "/repo");
  assertEquals(cold.availability("/repo.review"), "removed");
  assertEquals(cold.archived("/repo.review"), true);
  assertEquals(cold.memberships("/repo.review")[0].repoID, "obsolete");
});

Deno.test("already lost affiliation is recovered from retained Git registration first", () => {
  const owner = new ProjectIdentity();
  owner.learn([selfClaim("/repo.review", "obsolete")]);
  assertEquals(owner.topology("/repo.review")?.parentDirectory, undefined);
  owner.learn([
    selfClaim("/repo.review", "obsolete", gone("worktree-metadata", "/repo")),
  ]);
  assertEquals(owner.topology("/repo.review")?.parentDirectory, "/repo");
  assertEquals(owner.archived("/repo.review"), true);
  assertEquals(owner.records()[0].repository, "/repo");
});

Deno.test("a stable native scope does not carry Git evidence to a different checkout leaf", () => {
  const owner = new ProjectIdentity();
  const observed = selfClaim("/scope", "native-id");
  const [fact] = observed.identities!;
  owner.learn([{
    ...observed,
    identities: [{
      ...fact,
      recordedRoot: "/old",
      repository: { checkout: "/old", ...gone("worktree-metadata", "/git") },
    }],
  }]);
  assertEquals(owner.archived("/old"), true);
  owner.learn([{
    ...observed,
    identities: [{
      ...fact,
      canonicalRoot: "/new",
      recordedRoot: "/new",
      inventory: [{ directory: "/new", kind: "checkout" }],
    }],
  }]);
  assertEquals(owner.records()[0].repository, undefined);
  assertEquals(owner.topology("/new")?.canonicalRoot, "/new");
  assertEquals(owner.availability("/new"), "present");
  assertEquals(owner.memberships("/new")[0].kind, "checkout");
  assertEquals(owner.archived("/new"), false);
});

Deno.test("stored affiliation outranks naming, and naming applies only as a last resort", () => {
  const owner = new ProjectIdentity();
  const claimed: ProjectSeed = {
    directory: "/other.run",
    sessionCount: 1,
    lastActivity: 1,
    authority: "current",
    identities: [{
      source: "native",
      repoID: "repo",
      canonicalRoot: "/repo",
      recordedRoot: "/other.run",
      inventory: [{ directory: "/other.run", kind: "worktree" }],
    }],
  };
  owner.learn([claimed]);
  owner.learn([{
    ...claimed,
    identities: [{
      ...claimed.identities![0],
      repository: { checkout: "/other.run", ...gone("name", "/other") },
    }],
  }]);
  assertEquals(owner.topology("/other.run")?.canonicalRoot, "/repo");
  const named = new ProjectIdentity();
  named.learn([selfClaim("/repo.review", "obsolete", gone("name", "/repo"))]);
  assertEquals(named.topology("/repo.review")?.parentDirectory, "/repo");
  assertEquals(named.archived("/repo.review"), true);
});

Deno.test("an undeterminable removed checkout is placed under unknown repository, never as a project", () => {
  const owner = new ProjectIdentity();
  owner.learn([selfClaim("/lost", "lost", gone("none"))]);
  const topology = owner.topology("/lost")!;
  assertEquals(topology.canonicalRoot, UNKNOWN);
  assertEquals(topology.parentDirectory, undefined);
  assertEquals(owner.archived("/lost"), true);
  // Unknown is not final: later recovery evidence still resolves it.
  owner.learn([selfClaim("/lost", "lost", gone("name", "/lo"))]);
  assertEquals(owner.topology("/lost")?.canonicalRoot, "/lo");
});

Deno.test("a later batch's stale native inventory does not revive a removed checkout", () => {
  const owner = new ProjectIdentity();
  const root = (inventory: string[]): ProjectSeed => ({
    directory: "/repo",
    sessionCount: 1,
    lastActivity: 1,
    authority: "current",
    identities: [{
      source: "native",
      repoID: "repo",
      canonicalRoot: "/repo",
      recordedRoot: "/repo",
      inventory: inventory.map((directory) => ({
        directory,
        kind: directory === "/repo" ? "checkout" : "worktree",
      })),
    }],
  });
  const stale = ["/repo", "/repo.a"];
  owner.learn([{
    ...root(stale),
    directory: "/repo.a",
    identities: [{
      ...root(stale).identities![0],
      recordedRoot: "/repo.a",
      repository: {
        checkout: "/repo.a",
        ...gone("worktree-metadata", "/repo"),
      },
    }],
  }]);
  assertEquals(owner.availability("/repo.a"), "removed");
  owner.learn([root(stale)]);
  assertEquals(owner.availability("/repo.a"), "removed");
  assertEquals(owner.archived("/repo.a"), true);
});

Deno.test("checkouts of one repository share its topology across native project IDs", () => {
  const owner = new ProjectIdentity();
  owner.learn([
    selfClaim("/repo", "main", {
      root: "/repo",
      present: true,
      evidence: "git",
    }),
    selfClaim("/repo.a", "other", {
      root: "/repo",
      present: true,
      evidence: "git",
    }),
  ]);
  assertEquals(owner.topology("/repo.a"), {
    repoID: "main",
    group: "repo:main",
    canonicalRoot: "/repo",
    leafDirectory: "/repo.a",
    parentDirectory: "/repo",
  });
  assertEquals(owner.topology("/repo")?.repoID, "main");
});

Deno.test("removal requires recorded worktree kind and current inventory, not unequal paths", () => {
  for (const kind of ["checkout", "worktree", "unknown"] as const) {
    const owner = new ProjectIdentity();
    const seed: ProjectSeed = {
      directory: "/other/src",
      sessionCount: 1,
      lastActivity: 1,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "repo",
        canonicalRoot: "/repo",
        recordedRoot: "/other",
        inventory: [{ directory: "/other", kind }],
      }],
    };
    owner.learn([seed]);
    assertEquals(owner.availability("/other"), "present");
    assertEquals(owner.archived("/other"), false);
    owner.learn([{
      ...seed,
      identities: [{ ...seed.identities![0], inventory: [] }],
    }]);
    assertEquals(
      owner.availability("/other"),
      kind === "worktree" ? "removed" : "unknown",
    );
    assertEquals(owner.archived("/other"), kind === "worktree");
    assertEquals(owner.memberships("/other")[0].inventory, "current");
    const restarted = new ProjectIdentity({
      list: () => owner.records(),
      save: () => {},
    });
    assertEquals(restarted.availability("/other"), "unknown");
    assertEquals(restarted.archived("/other"), false);
    owner.learn([{ ...seed, topology: null, identities: undefined }]);
    assertEquals(owner.availability("/other"), "unknown");
    assertEquals(owner.archived("/other"), false);
    assertEquals(owner.memberships("/other")[0].kind, kind);
    owner.learn([{
      ...seed,
      identities: [{ ...seed.identities![0], inventory: undefined }],
    }]);
    assertEquals(owner.availability("/other"), "unknown");
  }
});

Deno.test("checkout kind belongs to the recorded leaf, not its reused session scope", () => {
  const owner = new ProjectIdentity();
  const seed: ProjectSeed = {
    directory: "/shared/src",
    sessionCount: 1,
    lastActivity: 1,
    authority: "current",
    identities: [{
      source: "native",
      repoID: "repo",
      canonicalRoot: "/repo",
      recordedRoot: "/old",
      inventory: [{ directory: "/old", kind: "worktree" }],
    }],
  };
  owner.learn([seed]);
  owner.learn([{
    ...seed,
    identities: [{
      ...seed.identities![0],
      recordedRoot: "/new",
      inventory: [],
    }],
  }]);
  assertEquals(owner.memberships("/new")[0].kind, "unknown");
  assertEquals(owner.availability("/new"), "unknown");
  assertEquals(owner.archived("/new"), false);
});

Deno.test("non-Git folders, canonical roots and cold historical roots are never inferred removed", () => {
  for (const directory of ["/folder", "/repo", "/repo/nested"]) {
    const owner = new ProjectIdentity();
    owner.learn([{
      directory,
      sessionCount: 1,
      lastActivity: 1,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "repo",
        canonicalRoot: directory === "/folder" ? "" : "/repo",
        recordedRoot: directory,
        inventory: [],
      }],
    }]);
    assertEquals(owner.availability(directory), "unknown");
  }
});

Deno.test("an unproven recorded worktree cannot become removed from inventory absence", () => {
  const owner = new ProjectIdentity({
    list: () => [{
      source: "native",
      repoID: "repo",
      scope: "/unproven",
      canonicalRoot: "/repo",
      leafDirectory: "/unproven",
      kind: "worktree",
      proven: false,
      availability: "unknown",
    }],
    save: () => {},
  });
  owner.learn([{
    directory: "/unproven",
    sessionCount: 1,
    lastActivity: 1,
    authority: "current",
    identities: [{
      source: "native",
      repoID: "repo",
      canonicalRoot: "/repo",
      recordedRoot: null,
      inventory: [],
    }],
  }]);
  assertEquals(owner.availability("/unproven"), "unknown");
  assertEquals(owner.archived("/unproven"), false);
});

function bindSingleRepo(count: number) {
  const owner = new ProjectIdentity({
    list: () =>
      Array.from({ length: count }, (_, i) => ({
        source: "native",
        repoID: "one",
        scope: `/old/w${i}`,
        canonicalRoot: "/old",
        leafDirectory: `/old/w${i}`,
        kind: "worktree" as const,
        availability: "unknown" as const,
        proven: true,
      })),
    save: () => {
      throw new Error("preparation must not save");
    },
  });
  return { owner, seeds: [selfClaim("/new", "one")] };
}

Deno.test("seed preparation leaves the old identity readable during and after a held continuation", async () => {
  const { owner, seeds } = bindSingleRepo(1024);
  const before = owner.records();
  const topologies = owner.topologies();
  const revision = owner.revision;
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const notifications: unknown[] = [];
  owner.listen((changes) => notifications.push(changes));
  const preparing = owner.prepareLearn(seeds, undefined, {
    yieldToIO: (phase) => {
      if (phase !== "changed-records") return Promise.resolve();
      held.resolve();
      return release.promise;
    },
  });
  assertEquals(
    await Promise.race([
      held.promise.then(() => "held"),
      preparing.then(() => "finished"),
    ]),
    "held",
  );
  assertEquals(owner.revision, revision);
  assertEquals(owner.records(), before);
  assertEquals(owner.topologies(), topologies);
  assertEquals(owner.leaf("/old/w13/code", "one"), "/old/w13");
  release.resolve();
  const plan = await preparing;
  assert(plan);
  assert(owner.isPreparedLearnCurrent(plan));
  assert(!new ProjectIdentity().isPreparedLearnCurrent(plan));
  assertEquals(owner.revision, revision);
  assertEquals(owner.records(), before);
  assertEquals(owner.topologies(), topologies);
  assertEquals(notifications, []);
});

Deno.test("interleaved Git evidence invalidates seed preparation both while suspended and after completion", async () => {
  let saves = 0;
  const owner = new ProjectIdentity({ list: () => [], save: () => saves++ });
  const seed = selfClaim("/clone", "one");
  owner.learn([seed]);
  const plan = await owner.prepareLearn([seed]);
  assert(plan);
  assert(owner.isPreparedLearnCurrent(plan));
  let evidenceRan = false;
  const obsolete = await owner.prepareLearn(
    Array.from({ length: 1024 }, () => seed),
    undefined,
    {
      yieldToIO: () => {
        assert(
          !evidenceRan,
          "stale preparation must stop at the first resumption",
        );
        evidenceRan = true;
        owner.reconcileEvidence({
          directory: "/clone",
          repository: {
            checkout: "/clone",
            root: "/repo",
            present: true,
            evidence: "git",
          },
        });
        return Promise.resolve();
      },
    },
  );
  assert(evidenceRan);
  assertEquals(obsolete, undefined);
  assert(!owner.isPreparedLearnCurrent(plan));
  assertEquals(owner.topology("/clone")?.canonicalRoot, "/repo");
  assertEquals(saves, 2);
});

Deno.test("seed preparation yields I/O inside a single repo's relocation and changed-record loops", async () => {
  const { owner, seeds } = bindSingleRepo(2048);
  let relocation = 0;
  let changedRecords = 0;
  const plan = await owner.prepareLearn(seeds, undefined, {
    yieldToIO: (phase) => {
      if (phase === "native-facts") relocation++;
      if (phase === "changed-records") changedRecords++;
      return new Promise((resolve) => setTimeout(resolve, 0));
    },
  });
  assert(plan);
  assert(relocation > 1);
  assert(changedRecords > 1);

  let finished = false;
  const channel = new MessageChannel();
  try {
    const io = new Promise<boolean>((resolve) => {
      channel.port1.onmessage = () => resolve(finished);
    });
    channel.port2.postMessage(null);
    const preparing = owner.prepareLearn(seeds).then(() => {
      finished = true;
    });
    assertEquals(await io, false, "default scheduler must let I/O through");
    await preparing;
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
});

Deno.test("cancelled seed preparation leaves no current plan", async () => {
  const { owner, seeds } = bindSingleRepo(1024);
  const abort = new AbortController();
  let yields = 0;
  const plan = await owner.prepareLearn(seeds, undefined, {
    signal: abort.signal,
    yieldToIO: () => {
      yields++;
      abort.abort();
      return Promise.resolve();
    },
  });
  assertEquals(yields, 1);
  assertEquals(plan, undefined);
  assertEquals(owner.revision, 0);
});

Deno.test("seed acceptance preserves the original source, metadata and alias topology", () => {
  const owner = new ProjectIdentity(undefined, "legacy");
  owner.learn([
    remoteFact("/legacy", "legacy-id", { key: "old.example/repo" }),
  ]);
  const main = "/a", other = "/b", work = "/b.work";
  owner.learn([
    remoteFact(other, "other", shared),
    remoteFact(main, "main", shared),
    selfClaim(work, "other", gone("worktree-metadata", other)),
  ], "peer");
  assertEquals(owner.topology(work), {
    repoID: "other",
    group: shared.key,
    nativeGroup: 'instance:["peer","other"]',
    canonicalRoot: main,
    leafDirectory: work,
    parentDirectory: main,
  });
  assertEquals(owner.memberships(work)[0]?.kind, "worktree");
  assertEquals(owner.archived(work), true);
  const revision = owner.revision;
  assertEquals(owner.learn([], "peer"), {
    repos: new Set<string>(),
    directories: new Set<string>(),
  });
  assertEquals(owner.revision, revision);
  assertEquals(owner.topology("/legacy")?.repoID, "legacy-id");
  assertEquals(owner.owner(work), "org");
});

Deno.test("a failed synchronous checkout save leaves a prepared seed change unpublished", () => {
  const owner = new ProjectIdentity({
    list: () => [],
    save: () => {
      throw new Error("commit failed");
    },
  });
  assertThrows(
    () => owner.learn([selfClaim("/candidate", "candidate")]),
    Error,
    "commit failed",
  );
  assertEquals(owner.records(), []);
  assertEquals(owner.topologies(), []);
  assertEquals(owner.revision, 0);
});

Deno.test("prepared project identity is published only when finishPreparedLearn runs", async function finishPreparedSeed() {
  const owner = new ProjectIdentity();
  const plan =
    (await owner.prepareLearn([selfClaim("/candidate", "candidate")]))!;
  assertEquals(owner.records(), []);
  assertEquals(owner.revision, 0);
  const change = owner.finishPreparedLearn(plan);
  assertEquals(change.directories.has("/candidate"), true);
  assertEquals(owner.topology("/candidate")?.repoID, "candidate");
  const revision = owner.revision;
  assertEquals(owner.finishPreparedLearn(plan), {
    repos: new Set<string>(),
    directories: new Set<string>(),
  });
  assertEquals(owner.revision, revision);
});

Deno.test("private prepared topology lets rank work see candidates without advancing project authority", async function previewProjectSeedTopology() {
  const owner = new ProjectIdentity();
  const plan = (await owner.prepareLearn([selfClaim("/seed-view", "repo")]))!;
  const preview = owner.previewPreparedLearn(plan)!;
  assertEquals(preview.current(), true);
  assertEquals(preview.topology.topology("/seed-view")?.repoID, "repo");
  assertEquals(owner.topology("/seed-view"), undefined);
  owner.learn([selfClaim("/different", "other")]);
  assertEquals(preview.current(), false);
  assertEquals(owner.previewPreparedLearn(plan), undefined);
  assertEquals(owner.topology("/seed-view"), undefined);
});

Deno.test("failed checkout save cannot install prepared project identity", async function noSeedOnFailure() {
  const owner = new ProjectIdentity({
    list: () => [],
    save: () => {
      throw new Error("commit failed");
    },
  });
  const plan =
    (await owner.prepareLearn([selfClaim("/candidate", "candidate")]))!;
  assertThrows(
    () => owner.finishPreparedLearn(plan),
    Error,
    "commit failed",
  );
  assertEquals(owner.records(), []);
  assertEquals(owner.revision, 0);
});

Deno.test("Issue 2.313: Path 2 unreconciled worktree alias shares D84 remote group, prefers native owner, and nests in projectTree", () => {
  const main = "/Projects/configqml";
  const clone = "/Projects/configqml.clone";
  const alias = "/Projects/configqml.hotfix-055";
  const remote = { key: "github.com/org/configqml", owner: "org" };
  const owner = new ProjectIdentity({
    list: () => [
      {
        source: "otk:git-checkout",
        repoID: "aaa-git-shadow",
        scope: main,
        canonicalRoot: main,
        leafDirectory: main,
        repository: main,
        kind: "checkout",
        availability: "present",
        proven: true,
      },
      {
        source: "native",
        repoID: "native-configqml",
        scope: alias,
        canonicalRoot: main,
        leafDirectory: alias,
        kind: "worktree",
        availability: "unknown",
        proven: true,
      },
    ],
    save: () => {},
  });
  owner.learn([
    remoteFact(main, "native-configqml", remote),
    remoteFact(clone, "clone-configqml", remote),
  ]);
  const mainTopology = owner.topology(main)!;
  const aliasTopology = owner.topology(alias)!;
  assertEquals(mainTopology.group, remote.key);
  assertEquals(aliasTopology.group, remote.key);
  assertEquals(aliasTopology.repoID, "native-configqml");
  assertEquals(aliasTopology.canonicalRoot, main);
  assertEquals(aliasTopology.parentDirectory, main);
  assertEquals(
    projectTopologyGroup(aliasTopology),
    projectTopologyGroup(mainTopology),
  );
  const tree = projectTree([
    {
      directory: main,
      sidecarId: "local",
      status: "none",
      topology: mainTopology,
      added: true,
      inactive: false,
      lastVisit: 1,
      unread: false,
      ageing: 0,
    },
    {
      directory: alias,
      sidecarId: "local",
      status: "none",
      topology: aliasTopology,
      added: true,
      inactive: false,
      lastVisit: 1,
      unread: false,
      ageing: 0,
    },
  ]);
  assertEquals(tree.length, 1);
  assertEquals(tree[0].project.directory, main);
  assertEquals(tree[0].children.map((c) => c.project.directory), [alias]);
});

const seed = (
  directory: string,
  root: string | null,
  inventory?: string[],
): ProjectSeed => ({
  directory,
  hasSessions: true,
  sessionCount: 1,
  lastActivity: 1,
  authority: "current",
  identities: [{
    source: "fixture",
    repoID: "repo",
    canonicalRoot: "/repo",
    recordedRoot: root,
    inventory: inventory?.map((directory) => ({
      directory,
      kind: "worktree" as const,
    })),
  }],
});

Deno.test("checkout history survives store reopen and canonical relocation without changing source scopes", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "checkout-history-" });
  try {
    let db = new OtkDb(directory, [checkoutsMigrations], { busyms: 0 });
    new ProjectIdentity(new Checkouts(db)).learn([
      seed("/tree/src", "/tree", ["/repo", "/tree"]),
    ]);
    await db.close();
    db = new OtkDb(directory, [checkoutsMigrations], { busyms: 0 });
    try {
      const owner = new ProjectIdentity(new Checkouts(db));
      assertEquals(owner.leaf("/tree/src", "repo"), "/tree");
      assertEquals(owner.availability("/tree"), "unknown");
      const moved = seed("/tree/src", null, ["/relocated"]);
      moved.identities = [{
        ...moved.identities![0],
        canonicalRoot: "/relocated",
      }];
      owner.learn([moved]);
      assertEquals(owner.leaf("/tree/src", "repo"), "/tree");
      assertEquals(owner.topology("/tree")?.parentDirectory, "/relocated");
      assertEquals(owner.availability("/tree"), "removed");
      assertEquals(new Checkouts(db).list()[0].scope, "/tree/src");
    } finally {
      await db.close();
    }
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
});

for (const replacement of ["scope", "source"] as const) {
  Deno.test(`durable ${replacement} authority does not revive old owners when inventory is unavailable after restart`, async () => {
    const directory = Deno.makeTempDirSync({ prefix: "checkout-authority-" });
    let db: OtkDb | undefined;
    try {
      db = new OtkDb(directory, [checkoutsMigrations], { busyms: 0 });
      const owner = new ProjectIdentity(new Checkouts(db));
      const first = seed("/tree/src/lib", "/tree", ["/tree"]);
      owner.learn([first]);
      owner.learn([{
        ...first,
        identities: [{
          ...first.identities![0],
          source: replacement === "source" ? "new-source" : "fixture",
          repoID: "new-repo",
          canonicalRoot: "/new",
          recordedRoot: "/tree/src",
          inventory: [{ directory: "/tree/src", kind: "checkout" }],
        }],
      }]);
      const memberships = owner.memberships("/tree/src").map((
        { source, repoID, directory, leafDirectory },
      ) => ({ source, repoID, directory, leafDirectory }));
      await db.close();
      db = new OtkDb(directory, [checkoutsMigrations], { busyms: 0 });
      const restarted = new ProjectIdentity(new Checkouts(db));
      assertEquals(restarted.records().length, 2, "history is preserved");
      assertEquals(restarted.leaf("/tree/src/lib"), "/tree/src");
      assertEquals(restarted.memberships("/tree"), []);
      assertEquals(
        restarted.memberships("/tree/src").map((
          { source, repoID, directory, leafDirectory },
        ) => ({ source, repoID, directory, leafDirectory })),
        memberships,
      );
      assertEquals(restarted.availability("/tree/src"), "unknown");
    } finally {
      await db?.close();
      Deno.removeSync(directory, { recursive: true });
    }
  });
}

Deno.test("authority-only persistence failures cannot change the live owner or defeat retry", () => {
  let fail = false;
  const owner = new ProjectIdentity({
    list: () => [],
    save: () => {
      if (fail) throw new Error("authority unavailable");
    },
  });
  const first = seed("/shared", "/shared", ["/shared"]);
  const second = {
    ...first,
    identities: [{
      ...first.identities![0],
      repoID: "other",
      canonicalRoot: "/other",
    }],
  };
  owner.learn([first, second]);
  assertEquals(owner.topology("/shared"), undefined);
  fail = true;
  assertThrows(() => owner.learn([first]), Error, "authority unavailable");
  assertEquals(owner.topology("/shared"), undefined);
  assertEquals(owner.memberships("/shared").length, 2);
  fail = false;
  owner.learn([first]);
  assertEquals(owner.topology("/shared")?.repoID, "repo");
  assertEquals(owner.memberships("/shared").length, 1);
});

Deno.test("checkout v1 upgrades preserve history without inventing authority and atomically persist the next positive owner", async () => {
  const directory = Deno.makeTempDirSync({ prefix: "checkout-upgrade-" });
  let db: OtkDb | undefined;
  try {
    db = new OtkDb(directory, [{
      ...checkoutsMigrations,
      migrations: checkoutsMigrations.migrations.slice(0, 1),
    }], { busyms: 0 });
    db.connection.prepare(
      "INSERT INTO checkout_history VALUES(?,?,?,?,?,?,?,?)",
    ).run(
      "fixture",
      "repo",
      "/tree/src",
      "/repo",
      "/tree",
      "worktree",
      "present",
      1,
    );
    await db.close();
    db = new OtkDb(directory, [checkoutsMigrations], { busyms: 0 });
    const store = new Checkouts(db);
    assertEquals(
      store.authority(),
      undefined,
      "upgrade has no fabricated positive observation",
    );
    const owner = new ProjectIdentity(store);
    assertEquals(owner.leaf("/tree/src"), "/tree");
    const first = seed("/tree/src", "/tree", ["/tree"]);
    owner.learn([first]);
    const revision = owner.revision,
      records = owner.records(),
      authority = store.authority();
    db.connection.exec(
      "CREATE TRIGGER reject_authority BEFORE UPDATE ON checkout_authority BEGIN SELECT RAISE(ABORT,'authority rejected'); END",
    );
    assertThrows(
      () =>
        owner.learn([{
          ...first,
          identities: [{ ...first.identities![0], canonicalRoot: "/moved" }],
        }]),
      Error,
      "authority rejected",
    );
    assertEquals(owner.records(), records);
    assertEquals(owner.revision, revision);
    assertEquals(store.authority(), authority);
    assertEquals(
      store.list()[0].canonicalRoot,
      "/repo",
      "history and authority roll back together",
    );
    db.connection.exec("DROP TRIGGER reject_authority");
    owner.learn([{
      ...first,
      identities: [{ ...first.identities![0], canonicalRoot: "/moved" }],
    }]);
    assertEquals(owner.topology("/tree")?.parentDirectory, "/moved");
    await db.close();
    db = new OtkDb(directory, [checkoutsMigrations], { busyms: 0 });
    assertEquals(
      new ProjectIdentity(new Checkouts(db)).topology("/tree")?.parentDirectory,
      "/moved",
    );
  } finally {
    await db?.close();
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("prepareEvidence slices Git evidence reconciliation across serving turns with reconcileEvidence parity", async () => {
  const seeds = Array.from(
    { length: 512 },
    (_, i) => selfClaim(`/new/w${i}`, "one"),
  );
  const sliced = new ProjectIdentity();
  const direct = new ProjectIdentity();
  sliced.learn(seeds);
  direct.learn(seeds);
  const facts = {
    directory: "/new/w0",
    repository: {
      checkout: "/new/w0",
      root: "/new",
      present: true,
      evidence: "git" as const,
      remote: { key: "github.com/org/repo", owner: "org" },
    },
  };
  const phases: string[] = [];
  const plan = await sliced.prepareEvidence(facts, {
    yieldToIO: (phase) => {
      phases.push(phase);
      return Promise.resolve();
    },
  });
  assert(plan);
  assert(
    phases.length >= 2,
    `expected prepareEvidence to yield across multiple serving turns, got ${phases.length}`,
  );
  assert(phases.includes("snapshot") || phases.includes("git-evidence"));
  const slicedChange = sliced.finishPreparedLearn(plan);
  const directChange = direct.reconcileEvidence(facts);
  assertEquals(
    [...slicedChange.directories].sort(),
    [
      ...directChange.directories,
    ].sort(),
  );
  assertEquals(sliced.records(), direct.records());
  assertEquals(sliced.topologies(), direct.topologies());

  // Interleaved mutation invalidates in-flight prepareEvidence cleanly.
  let mutated = false;
  const cancelled = await sliced.prepareEvidence(
    {
      directory: "/new/w1",
      repository: {
        checkout: "/new/w1",
        root: "/new",
        present: true,
        evidence: "git",
        remote: { key: "github.com/org/other", owner: "org" },
      },
    },
    {
      yieldToIO: () => {
        if (!mutated) {
          mutated = true;
          sliced.learn([selfClaim("/interleaved", "interleaved")]);
        }
        return Promise.resolve();
      },
    },
  );
  assertEquals(cancelled, undefined);
});

Deno.test("dotPrefixRosterCandidates matches dot-separated prefixes in O(dots) and evidenceRequest keeps Set parity", () => {
  const roster = [
    "/work/niriqml",
    "/work/a",
    "/work/a.b",
    "/work/.hidden",
    "/work/other",
    "/elsewhere/niriqml",
    "/repo",
  ];
  const rosterSet = new Set(roster);

  assertEquals(
    dotPrefixRosterCandidates("/work/niriqml.pr10", rosterSet),
    ["/work/niriqml"],
  );
  assertEquals(
    dotPrefixRosterCandidates("/work/a.b.c", rosterSet),
    ["/work/a", "/work/a.b"],
  );
  assertEquals(
    dotPrefixRosterCandidates("/work/.hidden.work", rosterSet),
    ["/work/.hidden"],
  );
  assertEquals(
    dotPrefixRosterCandidates("/work/.hidden", rosterSet),
    [],
  );
  assertEquals(
    dotPrefixRosterCandidates("/repo.work", rosterSet),
    ["/repo"],
  );
  assertEquals(
    dotPrefixRosterCandidates("/work/unrelated", rosterSet),
    [],
  );

  const owner = new ProjectIdentity();
  for (
    const dir of [
      "/work/niriqml.pr10",
      "/work/a.b.c",
      "/work/.hidden.work",
      "/repo.work",
    ]
  ) {
    assertEquals(
      owner.evidenceRequest(dir, rosterSet),
      owner.evidenceRequest(dir, roster),
    );
  }
});

Deno.test("identity record helpers classify availability-only, anchor-affecting, and durable-save transitions accurately", () => {
  const base: IdentityRecord = {
    source: "native",
    repoID: "r1",
    scope: "/repo.wt",
    canonicalRoot: "/repo",
    leafDirectory: "/repo.wt",
    kind: "worktree",
    availability: "unknown",
    proven: true,
    repository: "/repo",
    inventory: "unknown",
  };
  assertEquals(sameIdentityRecord(undefined, base), false);
  assertEquals(sameIdentityRecord(base, { ...base }), true);
  assertEquals(
    sameIdentityRecord(base, { ...base, availability: "removed" }),
    false,
  );
  assertEquals(
    sameIdentityRecord(base, { ...base, inventory: "current" }),
    false,
  );

  assertEquals(isAvailabilityOnlyRecordChange(undefined, base), false);
  assertEquals(
    isAvailabilityOnlyRecordChange(base, {
      ...base,
      availability: "removed",
      inventory: "current",
    }),
    true,
  );
  assertEquals(
    isAvailabilityOnlyRecordChange(base, { ...base, kind: "checkout" }),
    false,
  );
  assertEquals(
    isAvailabilityOnlyRecordChange(base, { ...base, repository: "/other" }),
    false,
  );

  const remotes = new Map([
    [
      "/repo",
      {
        repository: "/repo",
        remote: "github.com/org/repo",
        firstSeen: 1,
        readAt: 1,
      },
    ],
    [
      "/local",
      { repository: "/local", remote: null, firstSeen: 1, readAt: 1 },
    ],
  ]);
  const rootBefore: IdentityRecord = {
    ...base,
    scope: "/repo",
    leafDirectory: "/repo",
    kind: "checkout",
    availability: "present",
    inventory: "current",
  };
  // Worktree leaf does not affect remote group anchor.
  assertEquals(
    affectsRemoteGroupAnchor(
      base,
      { ...base, availability: "removed" },
      remotes,
    ),
    false,
  );
  // Root leaf with non-null remote DOES affect anchor selection.
  assertEquals(
    affectsRemoteGroupAnchor(
      rootBefore,
      { ...rootBefore, availability: "removed" },
      remotes,
    ),
    true,
  );
  // Root leaf with null remote does not affect remote group anchor.
  const localRoot: IdentityRecord = {
    ...rootBefore,
    scope: "/local",
    canonicalRoot: "/local",
    leafDirectory: "/local",
    repository: "/local",
  };
  assertEquals(
    affectsRemoteGroupAnchor(
      localRoot,
      { ...localRoot, availability: "removed" },
      remotes,
    ),
    false,
  );

  // durableRecordForSave preserves persisted present/removed when inventory is unknown.
  assertEquals(
    durableRecordForSave(base, "removed", "unknown").availability,
    "removed",
  );
  assertEquals(
    durableRecordForSave(base, "present", "unknown").availability,
    "present",
  );
  assertEquals(
    durableRecordForSave(
      { ...base, availability: "present" },
      "removed",
      "current",
    ).availability,
    "present",
  );

  // needsDurableRecordSave delegates to durableRecordForSave:
  // steady-state restart confirming persisted "removed" needs 0 SQLite writes.
  assertEquals(
    needsDurableRecordSave(
      base,
      { ...base, availability: "removed", inventory: "current" },
      "removed",
    ),
    false,
  );
  // Availability flip from persisted "removed" to live "present" DOES need a write.
  assertEquals(
    needsDurableRecordSave(
      base,
      { ...base, availability: "present", inventory: "current" },
      "removed",
    ),
    true,
  );
  // seed.topology === null transitioning ("present","current") -> ("unknown","unknown")
  // when persisted availability is "present" triggers 0 redundant SQLite writes.
  const livePresent: IdentityRecord = {
    ...base,
    availability: "present",
    inventory: "current",
  };
  const unknownAfterLoss: IdentityRecord = {
    ...base,
    availability: "unknown",
    inventory: "unknown",
  };
  assertEquals(
    needsDurableRecordSave(livePresent, unknownAfterLoss, "present"),
    false,
  );
});

Deno.test("reconcileEvidenceBatch and prepareEvidenceBatch match sequential reconcileEvidence across mixed facts", async () => {
  const seeds = [
    remoteFact("/main", "r1", shared, "/main"),
    selfClaim("/main.w1", "r1"),
    selfClaim("/main.w2", "r1"),
    remoteFact("/clone", "r2", shared, "/clone"),
    remoteFact("/solo", "r3", { key: "github.com/org/solo" }, "/solo"),
  ];
  const batchFacts = [
    {
      directory: "/main.w1",
      repository: {
        checkout: "/main.w1",
        root: "/main",
        present: true,
        evidence: "git" as const,
        remote: shared,
      },
    },
    {
      directory: "/main.w2",
      repository: {
        checkout: "/main.w2",
        root: "/main",
        present: false,
        evidence: "worktree-metadata" as const,
      },
    },
    {
      directory: "/solo",
      repository: null,
    },
    {
      directory: "/fresh-git",
      repository: {
        checkout: "/fresh-git",
        root: "/fresh-git",
        present: true,
        evidence: "git" as const,
        remote: null,
      },
    },
  ];
  const sequential = new ProjectIdentity();
  const batched = new ProjectIdentity();
  const prepared = new ProjectIdentity();
  sequential.learn(seeds);
  batched.learn(seeds);
  prepared.learn(seeds);

  for (const fact of batchFacts) sequential.reconcileEvidence(fact);
  batched.reconcileEvidenceBatch(batchFacts);
  const plan = await prepared.prepareEvidenceBatch(batchFacts);
  assert(plan);
  prepared.finishPreparedLearn(plan);

  assertEquals(batched.records(), sequential.records());
  assertEquals(batched.topologies(), sequential.topologies());
  assertEquals(prepared.records(), sequential.records());
  assertEquals(prepared.topologies(), sequential.topologies());
});

Deno.test("availability-only batch fast path sets flags, preserves #repoInventories, and keeps previewPreparedLearn non-mutating", async () => {
  const seeds: ProjectSeed[] = [
    {
      directory: "/repo",
      sessionCount: 1,
      lastActivity: 10,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r1",
        canonicalRoot: "/repo",
        recordedRoot: "/repo",
        inventory: [
          { directory: "/repo", kind: "checkout" },
          { directory: "/repo.w1", kind: "worktree" },
        ],
      }],
    },
    {
      directory: "/repo.w1",
      sessionCount: 1,
      lastActivity: 10,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r1",
        canonicalRoot: "/repo",
        recordedRoot: "/repo.w1",
        inventory: [
          { directory: "/repo", kind: "checkout" },
          { directory: "/repo.w1", kind: "worktree" },
        ],
      }],
    },
    {
      directory: "/local",
      sessionCount: 1,
      lastActivity: 10,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r2",
        canonicalRoot: "/local",
        recordedRoot: "/local",
        inventory: [{ directory: "/local", kind: "checkout" }],
      }],
    },
  ];
  const identity = new ProjectIdentity();
  identity.learn(seeds);
  // Seed initial Git repository metadata on /repo.w1 and null remote on /local.
  identity.reconcileEvidenceBatch([
    {
      directory: "/repo.w1",
      repository: {
        checkout: "/repo.w1",
        root: "/repo",
        present: true,
        evidence: "git",
      },
    },
    {
      directory: "/local",
      repository: {
        checkout: "/local",
        root: "/local",
        present: true,
        evidence: "git",
        remote: null,
      },
    },
  ]);
  // Transition /local to removed first so next present transition is orderRelevant.
  const toRemoved = identity.reconcileEvidenceBatch([
    {
      directory: "/local",
      repository: {
        checkout: "/local",
        root: "/local",
        present: false,
        evidence: "none",
      },
    },
    {
      directory: "/repo.w1",
      repository: {
        checkout: "/repo.w1",
        root: "/repo",
        present: false,
        evidence: "worktree-metadata",
      },
    },
  ]);
  assertEquals(toRemoved.availabilityOnly, true);
  assertEquals(toRemoved.orderRelevant?.size ?? 0, 0);
  assertEquals(identity.availability("/repo.w1"), "removed");
  assertEquals(identity.archived("/repo.w1"), true);

  // Preview an availability-only transition to present: must not mutate live state.
  const plan = identity.prepareReconcileEvidenceBatch([
    {
      directory: "/local",
      repository: {
        checkout: "/local",
        root: "/local",
        present: true,
        evidence: "git",
        remote: null,
      },
    },
  ]);
  const preview = identity.previewPreparedLearn(plan);
  assert(preview);
  assertEquals(preview.change.availabilityOnly, true);
  assertEquals(preview.change.orderRelevant?.has("/local"), true);
  // Live state is still "removed" before finishPreparedLearn.
  assertEquals(identity.availability("/local"), "removed");
  const committed = identity.finishPreparedLearn(plan);
  assertEquals(committed.availabilityOnly, true);
  assertEquals(committed.orderRelevant?.has("/local"), true);
  assertEquals(identity.availability("/local"), "present");

  // Preserved #repoInventories allows an unchanged learn to hit #isUnchangedLearn in 1 slice.
  let slices = 0;
  const unchangedPlan = await identity.prepareLearn(seeds, undefined, {
    startSlice: () => {
      slices++;
      return () => {};
    },
  });
  assert(unchangedPlan);
  assertEquals(slices, 1);
  assertEquals(identity.finishPreparedLearn(unchangedPlan).directories.size, 0);
});

Deno.test("hasOtherLeaf fallback scan ignores superseded non-current records when overlay touches checkout", () => {
  const identity = new ProjectIdentity();
  // First learn: old repo r-old claims /target as canonicalRoot from leaf /target.wt.
  identity.learn([
    {
      directory: "/target.wt",
      sessionCount: 1,
      lastActivity: 1,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r-old",
        canonicalRoot: "/target",
        recordedRoot: "/target.wt",
        inventory: [{ directory: "/target.wt", kind: "worktree" }],
      }],
    },
  ]);
  // Supersede /target.wt with r-new (canonicalRoot: "/other"), making r-old non-current.
  identity.learn([
    {
      directory: "/target.wt",
      sessionCount: 1,
      lastActivity: 2,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r-new",
        canonicalRoot: "/other",
        recordedRoot: "/target.wt",
        inventory: [{ directory: "/target.wt", kind: "worktree" }],
      }],
    },
    {
      directory: "/target",
      sessionCount: 1,
      lastActivity: 2,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r-target",
        canonicalRoot: "/target",
        recordedRoot: "/target",
        inventory: [{ directory: "/target", kind: "checkout" }],
      }],
    },
    {
      directory: "/target/sub",
      sessionCount: 1,
      lastActivity: 2,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r-target",
        canonicalRoot: "/target",
        recordedRoot: null,
      }],
    },
  ]);
  // Move /target/sub -> /target via evidence "name" with root: null so
  // overlayTouchedRoots.has("/target") is true and recordedRepository consults
  // hasOtherLeaf("/target"). Superseded r-old must be ignored by isCurrent().
  identity.reconcileEvidenceBatch([
    {
      directory: "/target/sub",
      repository: {
        checkout: "/target",
        root: null,
        present: false,
        evidence: "name",
      },
    },
  ]);
  assertEquals(identity.topology("/target")?.canonicalRoot, UNKNOWN);
});

test("cold-start persistence preserves persisted availability, skips redundant SQLite writes, and rolls back on save failure", async () => {
  const state = await tempDir("cold-start-persist-");
  const db = new OtkDb(state, [checkoutsMigrations], { busyms: 0 });
  try {
    const store = new Checkouts(db);
    const initial = new ProjectIdentity(store);
    initial.learn([
      {
        directory: "/repo",
        sessionCount: 1,
        lastActivity: 1,
        authority: "current",
        identities: [{
          source: "native",
          repoID: "r1",
          canonicalRoot: "/repo",
          recordedRoot: "/repo",
          inventory: [{ directory: "/repo", kind: "checkout" }],
        }],
      },
      {
        directory: "/repo.wt",
        sessionCount: 1,
        lastActivity: 1,
        authority: "current",
        identities: [{
          source: "native",
          repoID: "r1",
          canonicalRoot: "/repo",
          recordedRoot: "/repo.wt",
          inventory: [{ directory: "/repo", kind: "checkout" }],
        }],
      },
    ]);
    initial.reconcileEvidenceBatch([
      {
        directory: "/repo",
        repository: {
          checkout: "/repo",
          root: "/repo",
          present: true,
          evidence: "git",
        },
      },
      {
        directory: "/repo.wt",
        repository: {
          checkout: "/repo.wt",
          root: "/repo",
          present: false,
          evidence: "worktree-metadata",
        },
      },
    ]);
    assertEquals(
      store.list().find((r) => r.leafDirectory === "/repo.wt")?.availability,
      "removed",
    );

    // Cold restart: D55 requires unknown in-memory availability and archived === false.
    let saveCalls = 0;
    let failNextSave = false;
    const observedStore: ConstructorParameters<typeof ProjectIdentity>[0] = {
      list: () => store.list(),
      authority: () => store.authority(),
      remotes: () => store.remotes(),
      anchors: () => store.anchors(),
      departures: () => store.departures(),
      save: (...args) => {
        saveCalls++;
        if (failNextSave) throw new Error("disk full");
        store.save(...args);
      },
    };
    const cold = new ProjectIdentity(observedStore);
    assertEquals(cold.availability("/repo.wt"), "unknown");
    assertEquals(cold.archived("/repo.wt"), false);

    // Unrelated affiliation update (canonicalRoot relocation without live inventory)
    // must NOT clobber persisted "removed" back to "unknown" in SQLite.
    cold.learn([
      {
        directory: "/repo.wt",
        sessionCount: 1,
        lastActivity: 2,
        authority: "current",
        identities: [{
          source: "native",
          repoID: "r1",
          canonicalRoot: "/repo-relocated",
          recordedRoot: "/repo.wt",
        }],
      },
    ]);
    assertEquals(cold.availability("/repo.wt"), "unknown");
    assertEquals(
      store.list().find((r) => r.leafDirectory === "/repo.wt")?.availability,
      "removed",
    );

    // Live Git evidence confirming persisted "removed" updates in-memory state with 0 SQLite writes.
    saveCalls = 0;
    const confirmChange = cold.reconcileEvidenceBatch([
      {
        directory: "/repo.wt",
        repository: {
          checkout: "/repo.wt",
          root: "/repo",
          present: false,
          evidence: "worktree-metadata",
        },
      },
    ]);
    assertEquals(confirmChange.availabilityOnly, true);
    assertEquals(saveCalls, 0);
    assertEquals(cold.availability("/repo.wt"), "removed");
    assertEquals(cold.archived("/repo.wt"), true);

    // Thrown history.save() rolls back both in-memory state and #persistedAvailability.
    failNextSave = true;
    assertThrows(
      () =>
        cold.reconcileEvidenceBatch([
          {
            directory: "/repo.wt",
            repository: {
              checkout: "/repo.wt",
              root: "/repo",
              present: true,
              evidence: "git",
            },
          },
        ]),
      Error,
      "disk full",
    );
    assertEquals(cold.availability("/repo.wt"), "removed");
    assertEquals(
      store.list().find((r) => r.leafDirectory === "/repo.wt")?.availability,
      "removed",
    );

    // Now allow save: availability flip from "removed" -> "present" writes exactly once.
    failNextSave = false;
    saveCalls = 0;
    cold.reconcileEvidenceBatch([
      {
        directory: "/repo.wt",
        repository: {
          checkout: "/repo.wt",
          root: "/repo",
          present: true,
          evidence: "git",
        },
      },
    ]);
    assertEquals(saveCalls, 1);
    assertEquals(cold.availability("/repo.wt"), "present");
    assertEquals(
      store.list().find((r) => r.leafDirectory === "/repo.wt")?.availability,
      "present",
    );

    // seed.topology === null inventory loss (("present","current") -> ("unknown","unknown"))
    // on a native-only checkout whose persisted availability is "present" performs 0 SQLite writes.
    cold.learn([
      {
        directory: "/native-only",
        sessionCount: 1,
        lastActivity: 3,
        authority: "current",
        identities: [{
          source: "native",
          repoID: "r-native",
          canonicalRoot: "/native-only",
          recordedRoot: "/native-only",
          inventory: [{ directory: "/native-only", kind: "checkout" }],
        }],
      },
    ]);
    assertEquals(cold.availability("/native-only"), "present");
    assertEquals(
      store.list().find((r) => r.leafDirectory === "/native-only")
        ?.availability,
      "present",
    );
    saveCalls = 0;
    cold.learn([
      {
        directory: "/native-only",
        sessionCount: 1,
        lastActivity: 4,
        authority: "current",
        topology: null,
      },
    ]);
    assertEquals(saveCalls, 0);
    assertEquals(cold.availability("/native-only"), "unknown");
    assertEquals(
      store.list().find((r) => r.leafDirectory === "/native-only")
        ?.availability,
      "present",
    );
  } finally {
    await db.close();
  }
});

test("dequeuePreparationEntry prefers foreground over background with FIFO order per lane", () => {
  const foreground = ["fg-1", "fg-2"];
  const background = ["bg-1", "bg-2"];

  assertEquals(dequeuePreparationEntry(foreground, background), "fg-1");
  assertEquals(dequeuePreparationEntry(foreground, background), "fg-2");
  assertEquals(dequeuePreparationEntry(foreground, background), "bg-1");
  assertEquals(dequeuePreparationEntry(foreground, background), "bg-2");
  assertEquals(dequeuePreparationEntry(foreground, background), undefined);
});

test("IdentityPreparationQueue enforces mutual exclusion, foreground priority, same-tick coalescing, cancellation, and error isolation", async () => {
  // 1. Same-tick coalescing: background then foreground while idle runs foreground first.
  const queue = new IdentityPreparationQueue();
  const sameTickOrder: string[] = [];
  const priorities: IdentityPreparationPriority[] = [
    "background",
    "foreground",
  ];
  const bgSameTick = queue.enqueue(priorities[0], () => {
    sameTickOrder.push("bg-same-tick");
    return Promise.resolve("bg");
  });
  const fgSameTick = queue.enqueue(priorities[1], () => {
    sameTickOrder.push("fg-same-tick");
    return Promise.resolve("fg");
  });
  assertEquals(queue.pendingForeground, 1);
  assertEquals(queue.pendingBackground, 1);
  assertEquals(await Promise.all([bgSameTick, fgSameTick]), ["bg", "fg"]);
  assertEquals(sameTickOrder, ["fg-same-tick", "bg-same-tick"]);
  assertEquals(queue.active, false);

  // 2. Mutual exclusion + priority ordering while a background task is active.
  const order: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const bg1Started = Promise.withResolvers<void>();
  const releaseBg1 = Promise.withResolvers<void>();
  const bg1 = queue.enqueue("background", async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    order.push("bg-1-start");
    bg1Started.resolve();
    await releaseBg1.promise;
    order.push("bg-1-end");
    inFlight--;
    return 1;
  });
  await bg1Started.promise;
  assertEquals(queue.active, true);

  let cancelledWhileQueued = true;
  const bg2 = queue.enqueue("background", async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    order.push("bg-2");
    await Promise.resolve();
    inFlight--;
    return 2;
  });
  const bgCancelled = queue.enqueue(
    "background",
    () => {
      order.push("bg-cancelled");
      return Promise.resolve(99);
    },
    () => cancelledWhileQueued,
  );
  const fg1 = queue.enqueue("foreground", async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    order.push("fg-1");
    await Promise.resolve();
    inFlight--;
    return 3;
  });
  const fg2 = queue.enqueue("foreground", async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    order.push("fg-2");
    await Promise.resolve();
    inFlight--;
    return 4;
  });
  const bg3 = queue.enqueue("background", async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    order.push("bg-3");
    await Promise.resolve();
    inFlight--;
    return 5;
  });
  // Already-cancelled before enqueue resolves undefined immediately without running.
  let immediateRan = false;
  const immediateCancelled = await queue.enqueue(
    "foreground",
    () => {
      immediateRan = true;
      return Promise.resolve(100);
    },
    () => false,
  );
  assertEquals(immediateCancelled, undefined);
  assertEquals(immediateRan, false);

  // Cancel queued background entry before dequeue.
  cancelledWhileQueued = false;
  assertEquals(queue.pendingForeground, 2);
  assertEquals(queue.pendingBackground, 3);

  releaseBg1.resolve();
  assertEquals(await Promise.all([bg1, bg2, bgCancelled, fg1, fg2, bg3]), [
    1,
    2,
    undefined,
    3,
    4,
    5,
  ]);
  assertEquals(maxInFlight, 1);
  assertEquals(order, [
    "bg-1-start",
    "bg-1-end",
    "fg-1",
    "fg-2",
    "bg-2",
    "bg-3",
  ]);
  assertEquals(queue.active, false);

  // 3. Error isolation: throwing current() at enqueue, throwing current() at
  // dequeue, synchronous throw in work(), and async rejection in work() never
  // wedge subsequent entries.
  await assertRejects(
    () =>
      queue.enqueue(
        "foreground",
        () => Promise.resolve("never"),
        () => {
          throw new Error("enqueue current boom");
        },
      ),
    Error,
    "enqueue current boom",
  );

  const gate = Promise.withResolvers<void>();
  const holderStarted = Promise.withResolvers<void>();
  const holder = queue.enqueue("background", async () => {
    holderStarted.resolve();
    await gate.promise;
    return "held";
  });
  await holderStarted.promise;

  let failOnDequeue = false;
  const dequeueCurrentErr = queue.enqueue(
    "foreground",
    () => Promise.resolve("never"),
    () => {
      if (failOnDequeue) throw new Error("dequeue current boom");
      return true;
    },
  );
  failOnDequeue = true;

  const workReject = queue.enqueue(
    "foreground",
    () => Promise.reject(new Error("async work boom")),
  );
  const workSyncThrow = queue.enqueue("background", () => {
    throw new Error("sync work boom");
  });
  const afterErrorsFg = queue.enqueue(
    "foreground",
    () => Promise.resolve("fg-ok"),
  );
  const afterErrorsBg = queue.enqueue(
    "background",
    () => Promise.resolve("bg-ok"),
  );

  gate.resolve();
  assertEquals(await holder, "held");
  await assertRejects(() => dequeueCurrentErr, Error, "dequeue current boom");
  await assertRejects(() => workReject, Error, "async work boom");
  await assertRejects(() => workSyncThrow, Error, "sync work boom");
  assertEquals(await afterErrorsFg, "fg-ok");
  assertEquals(await afterErrorsBg, "bg-ok");
  assertEquals(queue.active, false);
});

test("ProjectIdentity.serializePreparation shares one priority-ordered queue per owner", async () => {
  const identity = new ProjectIdentity();
  const order: string[] = [];
  const bg1Started = Promise.withResolvers<void>();
  const releaseBg1 = Promise.withResolvers<void>();

  const bg1 = identity.serializePreparation("background", async () => {
    order.push("bg-1-start");
    bg1Started.resolve();
    await releaseBg1.promise;
    order.push("bg-1-end");
    return "bg-1";
  });
  await bg1Started.promise;

  const bg2 = identity.serializePreparation("background", () => {
    order.push("bg-2");
    return Promise.resolve("bg-2");
  });
  const fg = identity.serializePreparation("foreground", () => {
    order.push("fg");
    return Promise.resolve("fg");
  });
  const skipped = identity.serializePreparation(
    "foreground",
    () => {
      order.push("skipped");
      return Promise.resolve("skipped");
    },
    () => false,
  );

  releaseBg1.resolve();
  assertEquals(await Promise.all([bg1, bg2, fg, skipped]), [
    "bg-1",
    "bg-2",
    "fg",
    undefined,
  ]);
  assertEquals(order, ["bg-1-start", "bg-1-end", "fg", "bg-2"]);
});
