// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import {
  Checkouts,
  checkoutsMigrations,
  OtkDb,
  programsMigrations,
  ProgramStore,
  ProjectOrderStore,
  projectsMigrations,
  signingMigrations,
  SigningStore,
  type WriterRegistry,
} from "@otk/store";
import type { ProjectSeed } from "@otk/harness";
import { ProjectIdentity } from "../../../core/index/project-identity.ts";
import { ProjectOrder } from "../../../core/features/project-order.ts";
import {
  gatherProjectOrderEvidence,
  prepareProjectOrderEvidence,
  type ProjectOrderAdmission,
  writeProjectOrderAdmission,
} from "../../../core/features/project-order-admission.ts";
import { ProjectPrograms } from "../../../core/features/programs.ts";
import { SigningPolicy } from "../../../core/features/signing-policy.ts";
import { tempDir, test } from "../../support/resources.ts";

const oldRemote = "github.com/org/old";
const newRemote = "github.com/org/new";
const checkout = (
  directory: string,
  two: Partial<{ remote: string; present: boolean }> = {},
): ProjectSeed => ({
  directory,
  authority: "current",
  sessionCount: 1,
  lastActivity: 1,
  identities: [{
    source: "native",
    repoID: directory,
    canonicalRoot: "/z",
    recordedRoot: directory,
    repository: {
      checkout: directory,
      root: two.present === false ? null : directory,
      present: two.present !== false,
      evidence: two.present === false ? "none" : "git",
      remote: { key: two.remote ?? oldRemote },
    },
  }],
});

test("prepared rank evidence yields and does not require pairwise path witnesses", async function prepareRankSnapshot() {
  const identity = new ProjectIdentity();
  const seeds = Array.from({ length: 130 }, (_, i) => checkout(`/source-${i}`));
  const plan = (await identity.prepareLearn(seeds))!;
  const preview = identity.previewPreparedLearn(plan)!;
  let turns = 0;
  const evidence = await prepareProjectOrderEvidence(
    preview,
    () => true,
    () => {
      turns++;
      return Promise.resolve();
    },
  );
  assertEquals(
    evidence && "completeIdentity" in evidence &&
      evidence.completeIdentity.length,
    130,
  );
  assertEquals(turns > 0, true);
  assertEquals(identity.topology("/source-0"), undefined);
  const db = new OtkDb(await tempDir("rank-snapshot-"), [projectsMigrations], {
    busyms: 0,
  });
  try {
    const store = new ProjectOrderStore(db);
    db.write((tx) =>
      writeProjectOrderAdmission(store, tx, {
        user: "local",
        replay: true,
        directories: ["/source-0", "/source-1"],
        revised: [],
        evidence: evidence!,
      })
    );
    assertEquals(
      store.alias("local", "/source-0"),
      store.alias("local", "/source-1"),
    );
    assertNotEquals(store.alias("local", "/source-0"), undefined);
  } finally {
    db.close();
  }
});

test("only the current original remote anchor can inherit a departing slot", async () => {
  const db = new OtkDb(await tempDir("order-successor-"), [
    projectsMigrations,
    checkoutsMigrations,
  ], { busyms: 0 });
  const identity = new ProjectIdentity(new Checkouts(db));
  const store = new ProjectOrderStore(db);
  const order = new ProjectOrder(store, identity);
  const learn = (...seeds: ProjectSeed[]) =>
    order.admit(
      "u",
      seeds.map((s) => s.directory),
      identity.learn(seeds).directories,
    );
  try {
    learn(checkout("/a"), checkout("/z"));
    const original = store.alias("u", "/z")!;
    assertEquals(store.root("u", original), "/z");
    learn(checkout("/z", { present: false }));
    assertEquals(store.root("u", original), "/a");
    learn(checkout("/z"));
    learn(checkout("/a", { remote: newRemote }));
    assertEquals(store.root("u", original), "/z");
    assertNotEquals(store.alias("u", "/a"), original);
  } finally {
    order.close();
    db.close();
  }
});

test("after a restart, a persisted departing anchor yields rank to the surviving remote", async () => {
  const path = await tempDir("order-departure-");
  const open = (legacy = false) =>
    new OtkDb(path, [
      projectsMigrations,
      legacy
        ? {
          ...checkoutsMigrations,
          migrations: checkoutsMigrations.migrations.slice(0, 4),
        }
        : checkoutsMigrations,
    ], { busyms: 0 });
  let original: string;
  {
    const db = open(true);
    const history = new Checkouts(db);
    const identity = new ProjectIdentity({
      list: () => history.list(),
      authority: () => history.authority(),
      remotes: () => history.remotes(),
      anchors: () => history.anchors(),
      save: (records, authority, remotes, anchors) =>
        history.save(records, authority, remotes, anchors),
    });
    const store = new ProjectOrderStore(db);
    const order = new ProjectOrder(store, identity);
    try {
      identity.learn([checkout("/a"), checkout("/b"), checkout("/z")]);
      order.admit("u", ["/a", "/b", "/z", "/zz-tail"]);
      original = store.alias("u", "/z")!;
      assertEquals(store.root("u", original), "/z");
    } finally {
      order.close();
      db.close();
    }
  }
  {
    const db = open();
    const store = new ProjectOrderStore(db);
    try {
      const identity = new ProjectIdentity(new Checkouts(db));
      assertEquals(
        store.root("u", original),
        "/z",
        "the upgrade preserves the saved slot",
      );
      identity.learn([checkout("/z", { remote: newRemote })]);
      assertEquals(
        store.root("u", original),
        "/z",
        "order commit has not run yet",
      );
    } finally {
      db.close();
    }
  }
  {
    const db = open();
    const store = new ProjectOrderStore(db);
    const order = new ProjectOrder(
      store,
      new ProjectIdentity(new Checkouts(db)),
    );
    try {
      order.admit("u", []);
      assertEquals(store.root("u", original), "/a");
      assertEquals(store.list("u").map((r) => r.root), [
        "/a",
        "/z",
        "/zz-tail",
      ]);
      assertEquals(store.alias("u", "/b"), original);
      assertNotEquals(store.alias("u", "/z"), original);
    } finally {
      order.close();
      db.close();
    }
  }
});

test("D84 upgrade preserves rank and alias order, then reroots and splits directly after the old slot", async () => {
  const db = new OtkDb(await tempDir("grouped-order-"), [
    projectsMigrations,
    checkoutsMigrations,
  ], { busyms: 0 });
  const history = new Checkouts(db);
  const store = new ProjectOrderStore(db);
  const identity = new ProjectIdentity(history);
  const order = new ProjectOrder(store, identity);
  const main = "/main",
    clone = "/clone",
    first = "/clone.z",
    second = "/clone.a";
  const key = "github.com/org/repo";
  const fact = (
    directory: string,
    root = directory,
    remote?: string,
    present = true,
  ): ProjectSeed => ({
    directory,
    authority: "current",
    sessionCount: 1,
    lastActivity: 1,
    identities: [{
      source: "native",
      repoID: root,
      canonicalRoot: main,
      recordedRoot: directory,
      repository: {
        checkout: directory,
        root: present ? root : null,
        present,
        evidence: present ? "git" : "none",
        ...(remote === undefined ? {} : { remote: { key: remote } }),
      },
    }],
  });
  const learn = (...seeds: ProjectSeed[]) =>
    order.admit("u", [], identity.learn(seeds).directories);
  const roots = () => store.list("u").map((p) => p.root);
  try {
    for (const path of ["/start", main, "/middle", clone, "/end"]) {
      order.admit("u", [path]);
    }
    const primaryID = store.alias("u", main);
    const cloneID = store.alias("u", clone);
    learn(fact(main), fact(clone), fact(first, clone), fact(second, clone));
    order.admit("u", [first]);
    order.admit("u", [second]);
    const changes: unknown[] = [];
    const off = store.listen((change) => changes.push(change));
    // Simulate interruption after identity persisted, before order receives its revisions.
    identity.learn([fact(main, main, key), fact(clone, clone, key)]);
    const restart = new ProjectOrder(store, new ProjectIdentity(history));
    restart.admit("u", []);
    restart.close();
    assertEquals(roots(), ["/start", main, "/middle", "/end"]);
    assertEquals(changes, [{ user: "u", removed: [cloneID] }]);
    assertEquals(store.list("u")[1].directories, [main, clone, first, second]);
    off();

    learn(fact(main, main, undefined, false));
    assertEquals(roots(), ["/start", clone, "/middle", "/end"]);
    assertEquals(store.alias("u", clone), primaryID);
    assertEquals(store.list("u")[1].directories, [clone, main, first, second]);
    learn(fact(main, main, "github.com/org/other"));
    assertEquals(roots(), ["/start", clone, main, "/middle", "/end"]);
    assertEquals(store.list("u")[1].directories, [clone, first, second]);
    assertEquals(store.alias("u", clone), primaryID);
    assertEquals(
      db.connection.prepare(
        "SELECT rank FROM project_order WHERE user='u' ORDER BY rank",
      ).all().map((r) => r.rank),
      [0, 1, 2, 3, 4],
    );
  } finally {
    order.close();
    db.close();
  }
});

test("project order preserves proven checkout continuity without conflating clones", async () => {
  const path = await tempDir("project-order-");
  const db = new OtkDb(path, [projectsMigrations], { busyms: 5000 });
  try {
    const topology = new Map<
      string,
      NonNullable<ReturnType<ProjectIdentity["topology"]>>
    >();
    const membership = new Map<
      string,
      ReturnType<ProjectIdentity["memberships"]>
    >();
    const identity = {
      topology: (directory: string) => topology.get(directory),
      retired(directory: string) {
        const rows = membership.get(directory) ?? [];
        return rows.length > 0 &&
          rows.every((row) =>
            row.inventory === "current" && row.availability === "removed"
          );
      },
    };
    const evidence = (
      directory: string,
      root = directory,
      inventory: "current" | "unknown" = "current",
      availability: "present" | "removed" | "unknown" = "present",
    ) => {
      topology.set(directory, {
        repoID: "repo",
        leafDirectory: directory,
        canonicalRoot: root,
      });
      membership.set(directory, [{
        directory,
        source: "native",
        repoID: "repo",
        leafDirectory: directory,
        kind: "checkout",
        inventory,
        availability,
      }]);
    };
    const store = new ProjectOrderStore(db);
    db.connection.exec(
      "INSERT INTO project_order_legacy VALUES ('u','/a',0),('u','/otk',1),('u','/z',2),('v','/b',0),('v','/a',1)",
    );
    const order = new ProjectOrder(store, identity);
    const frames: number[] = [];
    order.listen(() => frames.push(order.revision));
    const roots = () =>
      order.frame("u").projects.map((row) => row.directories[0]);
    evidence("/otk");
    order.admit("u", ["/z", "/otk", "/a"]);
    assertEquals(roots(), ["/a", "/otk", "/z"]);
    assertEquals(frames, [2]);
    assertEquals(store.legacy("u"), []);
    order.admit("v", ["/d", "/c"]);
    assertEquals(order.frame("v").projects.map((row) => row.directories[0]), [
      "/b",
      "/a",
      "/c",
      "/d",
    ]);
    const otk = store.alias("u", "/otk");
    evidence("/clone");
    order.admit("u", ["/clone"]);
    evidence("/otk", "/otk", "unknown", "removed");
    evidence("/future-clone");
    order.admit("u", ["/future-clone"]);
    evidence("/otk", "/otk", "current", "removed");
    evidence("/new/otk");
    order.admit("u", ["/new/otk"]);
    assertEquals(roots(), ["/a", "/new/otk", "/z", "/clone", "/future-clone"]);
    assertEquals(store.alias("u", "/new/otk"), otk);
    const dirs = () => order.frame("u").projects[1].directories;
    evidence("/worktree", "/new/otk");
    order.admit("u", ["/worktree", "/late-worktree"]);
    assertEquals(dirs(), ["/new/otk", "/otk", "/worktree"]);
    evidence("/late-worktree", "/new/otk");
    order.admit("u", [], ["/late-worktree"]);
    topology.delete("/late-worktree");
    order.admit("u", [], ["/late-worktree"]);
    assertEquals(dirs(), ["/new/otk", "/otk", "/worktree", "/late-worktree"]);
    assertEquals(roots(), ["/a", "/new/otk", "/z", "/clone", "/future-clone"]);
    const cold = new ProjectOrder(store, {
      topology: () => undefined,
      retired: () => false,
    });
    cold.admit("u", ["/new/otk", "/otk"]);
    assertEquals(cold.frame("u").projects, order.frame("u").projects);
    cold.close();
    order.close();
  } finally {
    db.close();
    await Deno.remove(path, { recursive: true });
  }
});

test("a current but unproven checkout absence does not donate a persisted slot", async () => {
  const path = await tempDir("order-unknown-");
  const open = () =>
    new OtkDb(path, [projectsMigrations, checkoutsMigrations], { busyms: 0 });
  const fact = (directory: string): ProjectSeed => ({
    directory,
    authority: "current",
    sessionCount: 1,
    lastActivity: 1,
    identities: [{
      source: "native",
      repoID: "repo",
      canonicalRoot: directory,
      recordedRoot: directory,
      inventory: [{ directory, kind: "checkout" }],
    }],
  });
  {
    const db = open();
    const identity = new ProjectIdentity(new Checkouts(db));
    const order = new ProjectOrder(new ProjectOrderStore(db), identity);
    try {
      identity.learn([fact("/old")]);
      order.admit("u", ["/old"]);
      order.admit("u", ["/unrelated"]);
    } finally {
      order.close();
      db.close();
    }
  }
  const db = open();
  const identity = new ProjectIdentity(new Checkouts(db));
  const store = new ProjectOrderStore(db);
  const order = new ProjectOrder(store, identity);
  try {
    const saved = store.alias("u", "/old");
    const changes = identity.learn([fact("/new")]);
    assertEquals(
      identity.memberships("/old").map((m) => [m.availability, m.inventory]),
      [["unknown", "current"]],
    );
    order.admit("u", ["/new"], changes.directories);
    assertNotEquals(store.alias("u", "/new"), saved);
    assertEquals(store.list("u").map((row) => row.root), [
      "/unrelated",
      "/new",
    ]);
  } finally {
    order.close();
    db.close();
  }
});

test("transferring the root retains an owned root for surviving persisted aliases", async () => {
  const db = new OtkDb(await tempDir("order-transfer-"), [projectsMigrations], {
    busyms: 0,
  });
  const store = new ProjectOrderStore(db);
  try {
    const old = store.create("u", "/old", "old-native");
    const target = store.create("u", "/target");
    store.attach("u", "/keep", old);
    store.attach("u", "/old", target);
    assertEquals(store.list("u"), [
      { id: old, root: "/keep", directories: ["/keep"] },
      { id: target, root: "/target", directories: ["/target", "/old"] },
    ]);
    db.write((tx) => store.split("u", "/target", target, tx));
    assertEquals(store.root("u", target), "/old");
  } finally {
    db.close();
  }
});

test("project order upgrade repairs a stranded root without moving its saved slot", async () => {
  const path = await tempDir("order-root-upgrade-");
  const db = new OtkDb(path, [{
    ...projectsMigrations,
    migrations: projectsMigrations.migrations.slice(0, 3),
  }], { busyms: 0 });
  const store = new ProjectOrderStore(db);
  let id: string, target: string;
  try {
    id = store.create("u", "/gone", "former");
    target = store.create("u", "/target", "target");
    store.attach("u", "/retained", id);
    // Model the exact invalid row left by a pre-upgrade root transfer.
    db.connection.prepare(
      "UPDATE project_order_aliases SET id=?,ordinal=1 WHERE user='u' AND directory='/gone'",
    ).run(target);
  } finally {
    db.close();
  }
  const upgraded = new OtkDb(path, [projectsMigrations], { busyms: 0 });
  try {
    assertEquals(new ProjectOrderStore(upgraded).list("u"), [
      { id, root: "/retained", directories: ["/retained"] },
      {
        id: target,
        root: "/target",
        repo: "target",
        directories: ["/target", "/gone"],
      },
    ]);
  } finally {
    upgraded.close();
  }
});

function finishEvidence(work: ReturnType<typeof gatherProjectOrderEvidence>) {
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

test("detached rank admission follows collected roots and reads current retirement candidates in the write", async () => {
  const db = new OtkDb(await tempDir("order-command-continuity-"), [
    projectsMigrations,
  ], { busyms: 0 });
  try {
    const store = new ProjectOrderStore(db);
    const repoID = "native";
    const nativeGroup = "instance:checkout";
    const next = {
      repoID,
      nativeGroup,
      canonicalRoot: "/next",
      leafDirectory: "/next",
    };
    const topologyCalls: string[] = [];
    const work = gatherProjectOrderEvidence(
      {
        topology(directory) {
          topologyCalls.push(directory);
          if (directory === "/next") return next;
          if (directory === "/child") {
            return { ...next, leafDirectory: directory };
          }
        },
        retired: (directory) => directory.startsWith("/old"),
        compatibleRemote: (_directory, root) => root !== "/old-clone",
      },
      ["/old", "/old-clone", "/child"],
      [
        ["/next", "/old"],
        ["/next", "/old-clone"],
      ],
    );
    assertEquals(work.next().done, false);
    assertEquals(topologyCalls, []);
    const evidence = finishEvidence(work);
    assertEquals(topologyCalls, ["/old", "/old-clone", "/child", "/next"]);
    next.canonicalRoot = "/not-in-the-snapshot";
    const command = structuredClone(
      {
        user: "u",
        replay: false,
        directories: ["/child", "/child"],
        revised: [],
        evidence,
      } satisfies ProjectOrderAdmission,
    );
    const registry = {
      projectOrderAdmission: (input, tx) =>
        writeProjectOrderAdmission(store, tx, input),
    } satisfies WriterRegistry<{
      projectOrderAdmission: {
        input: ProjectOrderAdmission;
        result: undefined;
      };
    }>;
    const [old, clone] = db.write((tx) => {
      const old = store.create("u", "/old", nativeGroup, tx);
      const clone = store.create("u", "/old-clone", nativeGroup, tx);
      registry.projectOrderAdmission(command, tx);
      return [old, clone];
    });
    assertEquals(store.list("u"), [
      {
        id: old,
        root: "/next",
        repo: nativeGroup,
        directories: ["/next", "/old", "/child"],
      },
      {
        id: clone,
        root: "/old-clone",
        repo: nativeGroup,
        directories: ["/old-clone"],
      },
    ]);
  } finally {
    db.close();
  }
});

test("rank replay and both policy merges commit together or roll back on missing evidence", async () => {
  const db = new OtkDb(await tempDir("order-command-merge-"), [
    projectsMigrations,
    programsMigrations,
    signingMigrations,
  ], { busyms: 0 });
  const signing = new SigningStore(db);
  const programStore = new ProgramStore(db, signing);
  const store = new ProjectOrderStore(db, (user, retired, survivor, tx) => {
    programs.mergeExecution(user, retired, survivor, tx);
    signingPolicy.merge(retired, survivor, tx);
  });
  const programs = new ProjectPrograms(programStore, store, {
    owner: () => undefined,
  });
  const signingPolicy = new SigningPolicy(signing, programs);
  try {
    const survivor = store.create("u", "/keep");
    const retired = store.create("u", "/retired");
    store.attach("u", "/alias-z", retired);
    store.attach("u", "/alias-a", retired);
    const keepScope = { kind: "project", id: survivor } as const;
    const dropScope = { kind: "project", id: retired } as const;
    const keepExec = { mode: "host" } as const;
    const dropExec = { mode: "container", template: "old" } as const;
    const keepKey = { holderID: "keep", fingerprint: "keep-key" };
    const dropKey = { holderID: "drop", fingerprint: "drop-key" };
    programStore.policies.setExecution(keepScope, keepExec);
    programStore.policies.setExecution(dropScope, dropExec);
    signing.setPolicy(keepScope, keepKey);
    signing.setPolicy(dropScope, dropKey);
    db.connection.exec(
      "INSERT INTO project_order_legacy VALUES ('u','/legacy-z',0),('u','/legacy-a',1)",
    );
    const before = store.list("u");
    const legacy = store.legacy("u");
    const notices: unknown[] = [];
    const changes: unknown[] = [];
    programs.executionNotices.listen((notice) => notices.push(notice));
    store.listen((change) => changes.push(change));
    const evidence = finishEvidence(gatherProjectOrderEvidence({
      topology: (directory) =>
        directory === "/retired"
          ? { canonicalRoot: "/keep", leafDirectory: directory, repoID: "repo" }
          : undefined,
      grouped: (directory) => directory === "/retired",
      retired: () => false,
    }, [
      ...before.flatMap((row) => row.directories),
      ...legacy.map((row) => row.directory),
    ]));
    const command = structuredClone(
      {
        user: "u",
        replay: true,
        directories: [],
        revised: [],
        evidence,
      } satisfies ProjectOrderAdmission,
    );
    assertThrows(
      () =>
        db.write((tx) => {
          writeProjectOrderAdmission(store, tx, {
            ...command,
            directories: ["/missing"],
          });
        }),
      Error,
      "Missing project order directory evidence",
    );
    assertEquals(store.list("u"), before);
    assertEquals(store.legacy("u"), legacy);
    assertEquals(programStore.policies.execution(dropScope), dropExec);
    assertEquals(signing.policy(dropScope), dropKey);
    assertEquals(changes, []);
    assertEquals(notices, []);

    db.write((tx) => writeProjectOrderAdmission(store, tx, command));
    assertEquals(store.list("u").map((row) => row.directories), [
      ["/keep", "/retired", "/alias-z", "/alias-a"],
      ["/legacy-z"],
      ["/legacy-a"],
    ]);
    assertEquals(store.alias("u", "/retired"), survivor);
    assertEquals(store.legacy("u"), []);
    assertEquals(programStore.policies.execution(keepScope), keepExec);
    assertEquals(programStore.policies.execution(dropScope), undefined);
    assertEquals(signing.policy(keepScope), keepKey);
    assertEquals(signing.policy(dropScope), undefined);
    assertEquals(changes, [{ user: "u", removed: [retired] }]);
    assertEquals(notices.length, 1);
  } finally {
    programs.close();
    db.close();
  }
});
