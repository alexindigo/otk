// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { type ProjectSeed, runServingTurn } from "@otk/harness";
import {
  canYieldProjectionRetry,
  MAX_SLICED_PROJECTION_RETRIES,
  ProjectSummaries,
  sameSessionTopology,
} from "../../../core/index/project-summaries.ts";
import { ProjectIdentity } from "../../../core/index/project-identity.ts";
import {
  entityKey,
  type IndexMetadata,
  type ProjectSummary,
  type ProjectTopology,
} from "@otk/protocol";

Deno.test("restored finishes count once without adding sessions or touching unrelated projects", function placeRestoredFinish() {
  const published: string[] = [];
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    (row) => published.push(row.directory),
  );
  summaries.seed(["/old", "/new", "/other"].map((directory) => ({
    directory,
    sessionCount: 5,
    lastActivity: 20,
    authority: "current" as const,
  })));
  const read = (directory: string) => {
    const row = summaries.values.get(directory);
    return {
      status: row?.status,
      unseen: row?.unseenCount,
      count: row?.sessionCount,
    };
  };
  published.length = 0;
  summaries.restoreFinishes([["old-session", "/old"], ["old-session", "/old"]]);
  assertEquals(read("/old"), { status: "finished", unseen: 1, count: 5 });
  assertEquals([...new Set(published)], ["/old"]);
  summaries.restoredFinish("old-session", "/new");
  assertEquals(read("/old"), { status: "none", unseen: 0, count: 5 });
  assertEquals(read("/new"), { status: "finished", unseen: 1, count: 5 });
  summaries.restoredFinish("old-session");
  assertEquals(read("/new"), { status: "none", unseen: 0, count: 5 });
});

Deno.test("native seed preparation does not install a retired inventory", async function retiresNativeSeedCandidate() {
  const output: string[] = [];
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    (summary) => output.push(summary.directory),
  );
  const seeds = Array.from({ length: 512 }, (_, i) => ({
    directory: `/seed/${i}`,
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 10,
    authority: "current" as const,
  }));
  let current = true;
  const retired = summaries.seedNative(
    seeds,
    "",
    () => current,
    () => output.push("hierarchy"),
  );
  current = false;
  await retired;
  assertEquals(output, []);
  assertEquals(summaries.values.size, 0);
  await summaries.seedNative(
    seeds,
    "",
    () => true,
    () => output.push("hierarchy"),
  );
  assertEquals(summaries.values.size, seeds.length);
  assertEquals(output.at(-1), "hierarchy");
});

Deno.test("a seed update in the same topology does not revisit retained roots", async function keepSeedRefreshProjectLocal() {
  const ensured: string[] = [];
  class ObservedSummaries extends ProjectSummaries {
    override ensure(directory: string): void {
      ensured.push(directory);
      super.ensure(directory);
    }
  }
  const summaries = new ObservedSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
  );
  summaries.retain(["/other"]);
  const seed = {
    directory: "/seed",
    sessionCount: 1,
    hasSessions: true,
    lastActivity: 10,
    authority: "current" as const,
  };
  const publish = () => {};
  await summaries.seedNative([seed], "", () => true, publish);
  ensured.length = 0;
  await summaries.seedNative(
    [{ ...seed, lastActivity: 11 }],
    "",
    () => true,
    publish,
  );
  assertEquals(ensured, []);
  assertEquals(summaries.values.get("/other")?.directory, "/other");
  assertEquals(summaries.values.get("/seed")?.lastActivity, 11);
});

Deno.test("project metadata publishes just the changed repo aliases and ignores stale duplicate replies", () => {
  const published: string[] = [];
  const owner = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    (row) => published.push(row.directory),
  );
  const seeds = ["/one", "/alias", "/two"].map((directory) => ({
    directory,
    sessionCount: 1,
    lastActivity: 10,
    hasSessions: true,
    authority: "current" as const,
    presentation: { id: directory === "/two" ? "two" : "one", name: "Before" },
    nativeProject: {
      topology: directory === "/two" ? "/two" : "/one",
      updated: 1,
    },
  }));
  owner.seed(seeds);
  published.length = 0;
  const update = (name: string, updated: number, topology = "/one") => ({
    presentation: { id: "one", name },
    updated,
    topology,
  });
  assertEquals(owner.metadata(update("After", 2), "reply"), true);
  assertEquals(owner.metadata(update("After", 2), "event"), true);
  assertEquals(published.splice(0), ["/one", "/alias"]);
  assertEquals(owner.metadata(update("External", 3), "event"), true);
  assertEquals(owner.metadata(update("After", 2), "reply"), true);
  assertEquals(
    owner.metadata(update("Moved", 4, "/different"), "event"),
    false,
  );
  assertEquals(published.splice(0), ["/one", "/alias"]);
  owner.seed(seeds);
  assertEquals(published, []);
  assertEquals(owner.values.get("/one")?.presentation?.name, "External");
  assertEquals(owner.values.get("/alias")?.presentation?.name, "External");
  assertEquals(owner.values.get("/two")?.presentation?.name, "Before");
});

const entry = (id = "tstv1-a"): IndexMetadata => ({
  id,
  directory: "/other",
  projectID: "p",
  title: id,
  timeCreated: 1,
  timeUpdated: 2,
  archived: false,
  status: "idle",
  attention: {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  },
});

Deno.test("native topology staging preserves interleaved entry, metadata, and retention changes", async function restageNativeTopology() {
  const obsolete = "/retain-old";
  const required = "/retain-new";
  const activity = { work: { keys: ["work"], fresh: true } };
  const live = {
    ...entry(),
    directory: "/tree/src",
    timeUpdated: 42,
    activity,
  };
  const events: string[] = [];
  const retired: string[] = [];
  const known = Array.from({ length: 512 }, (_, i) => `/keep/${i}`);
  let mutate: (() => void) | undefined;
  let concurrent: Promise<void> | undefined;
  class ObservedSummaries extends ProjectSummaries {
    override leaf(directory: string, repoID?: string, instance?: string) {
      if (directory === obsolete && mutate) {
        concurrent = runServingTurn(mutate);
        mutate = undefined;
      }
      return super.leaf(directory, repoID, instance);
    }
  }
  const summaries = new ObservedSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
    (directory) => retired.push(directory),
  );
  const oldSeed: ProjectSeed = {
    directory: live.directory,
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 10,
    authority: "current",
    presentation: { id: "p", name: "Before" },
    nativeProject: { updated: 1, topology: "p" },
    identities: [{
      source: "native",
      repoID: "p",
      canonicalRoot: "/repo",
      recordedRoot: "/tree",
      inventory: [{ directory: "/tree", kind: "worktree" }],
    }],
  };
  const empty: ProjectSeed = {
    directory: required,
    hasSessions: false,
    sessionCount: 0,
    lastActivity: null,
    authority: "current",
  };
  const population: ProjectSeed = {
    ...empty,
    directory: "/concurrent-population",
    hasSessions: true,
    sessionCount: 1,
  };
  summaries.seed([oldSeed, empty, population]);
  summaries.retain([obsolete, ...known]);
  summaries.entry({ ...live, timeUpdated: 2, activity: undefined });

  mutate = () => {
    events.push("mutation");
    summaries.seed([{ ...population, sessionCount: 7 }]);
    summaries.entry(live);
    assertEquals(
      summaries.metadata({
        presentation: { id: "p", name: "Renamed" },
        updated: 3,
        topology: "p",
      }, "event"),
      true,
    );
    summaries.retain([required, ...known]);
  };
  let hierarchy: readonly IndexMetadata[] | undefined;
  await summaries.seedNative(
    [
      {
        ...oldSeed,
        identities: [{
          ...oldSeed.identities![0],
          canonicalRoot: "/moved",
        }],
      },
      { ...population, sessionCount: 2 },
    ],
    summaries.identity.legacyInstance,
    () => true,
    (affected) => {
      events.push("hierarchy");
      hierarchy = affected;
    },
  );
  await concurrent;
  assertEquals(events, ["mutation", "hierarchy"]);
  assertEquals(hierarchy, [live]);
  assertEquals(summaries.values.get("/tree")?.presentation?.name, "Renamed");
  assertEquals(summaries.values.get("/moved")?.status, "working");
  assertEquals(summaries.values.get("/tree")?.lastActivity, 42);
  assertEquals(summaries.values.has(obsolete), false);
  assertEquals(summaries.values.get(required)?.sessionCount, 0);
  assertEquals(retired.includes(required), false);
  summaries.touch(population.directory);
  assertEquals(summaries.values.get(population.directory)?.sessionCount, 7);
});

Deno.test("location forms retain empty worktree attention and roll it into the repository", () => {
  const owner = new ProjectSummaries(() => ({ seen: 0, finish: 0 }), () => {});
  owner.seed(["/repo", "/leaf"].map((directory) => ({
    directory,
    hasSessions: false,
    sessionCount: 0,
    lastActivity: null,
    authority: "current" as const,
    topology: {
      repoID: "repo",
      canonicalRoot: "/repo",
      leafDirectory: directory,
      ...(directory === "/leaf" ? { parentDirectory: "/repo" } : {}),
    },
  })));
  owner.locationForms({ "/leaf": 1 });
  owner.retain([]);
  assertEquals(owner.values.get("/leaf")?.locationForms, 1);
  assertEquals(owner.values.get("/leaf")?.status, "blocked");
  assertEquals(owner.values.get("/repo")?.locationForms, 1);
  assertEquals(owner.values.get("/repo")?.status, "blocked");
  assertEquals(owner.values.get("/repo")?.sessionCount, 0);
});

Deno.test("checkout dependencies retain orphan-only leaves and roll up once without changing population", () => {
  const owner = new ProjectSummaries(() => ({ seen: 0, finish: 0 }), () => {});
  owner.seed(["/repo", "/leaf"].map((directory) => ({
    directory,
    hasSessions: false,
    sessionCount: 0,
    lastActivity: null,
    authority: "current" as const,
    topology: {
      repoID: "repo",
      canonicalRoot: "/repo",
      leafDirectory: directory,
      ...(directory === "/leaf" ? { parentDirectory: "/repo" } : {}),
    },
  })));
  owner.terminalDependencies(new Map([["/repo", 1], ["/leaf", 2]]));
  owner.retain([]);
  assertEquals(owner.values.get("/leaf")?.dependencies, 2);
  assertEquals(owner.values.get("/repo")?.dependencies, 3);
  assertEquals(owner.values.get("/repo")?.direct?.dependencies, 1);
  assertEquals(owner.values.get("/repo")?.status, "dependencies");
  assertEquals(owner.values.get("/repo")?.sessionCount, 0);
  owner.authority("stale");
  assertEquals(owner.values.get("/repo")?.status, "dependencies");
  owner.terminalDependencies(new Map());
  assertEquals(owner.values.get("/repo")?.dependencies, undefined);
  assertEquals(owner.values.has("/repo"), false);
  assertEquals(owner.values.has("/leaf"), false);
});
Deno.test("unknown population retains last-known discovery without inventing empty-session projects", () => {
  const owner = new ProjectSummaries(() => ({ seen: 0, finish: 0 }), () => {});
  owner.seed([{
    directory: "/known",
    hasSessions: true,
    sessionCount: 12,
    lastActivity: 42,
    authority: "current",
  }]);
  owner.seed([{
    directory: "/known",
    sessionCount: null,
    lastActivity: null,
    authority: "unknown",
  }, {
    directory: "/unknown",
    sessionCount: null,
    lastActivity: null,
    authority: "unknown",
  }]);
  assertEquals(owner.values.get("/known")?.hasSessions, true);
  assertEquals(owner.values.get("/known")?.sessionCount, null);
  assertEquals(owner.values.get("/unknown")?.hasSessions, undefined);
  assertEquals(owner.values.get("/unknown")?.sessionCount, null);
  assertEquals(owner.values.get("/unknown")?.lastActivity, null);
});

Deno.test("D78: repository lamp shows an unseen finished checkout over work but blocked still wins", () => {
  const owner = new ProjectSummaries(
    (id) => ({ seen: 0, finish: id === "tstv1-done" ? 10 : 0 }),
    () => {},
  );
  owner.seed(["/repo", "/tree"].map((directory) => ({
    directory,
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 2,
    authority: "current" as const,
    topology: {
      repoID: "p",
      canonicalRoot: "/repo",
      leafDirectory: directory,
      ...(directory === "/tree" ? { parentDirectory: "/repo" } : {}),
    },
  })));
  owner.authority("current");
  owner.entry({ ...entry("tstv1-done"), directory: "/repo" });
  const running = {
    ...entry("tstv1-running"),
    directory: "/tree",
    activity: { work: { keys: ["run"], fresh: true } },
  };
  owner.entry(running);
  assertEquals(owner.values.get("/repo")?.direct?.status, "finished");
  assertEquals(owner.values.get("/tree")?.status, "working");
  assertEquals(owner.values.get("/repo")?.status, "finished");
  assertEquals(owner.values.get("/repo")?.unseenCount, 1);
  owner.locationForms({ "/tree": 1 });
  assertEquals(owner.values.get("/repo")?.status, "blocked");
});
Deno.test("project summaries own D78 status priority, persisted marks, recency and unavailable authority without digest", () => {
  let seen = 0, finish = 0;
  const emitted: ProjectSummary[] = [];
  const owner = new ProjectSummaries(
    (id) => id === "tstv1-a" ? ({ seen, finish }) : ({ seen: 0, finish: 0 }),
    (s) => emitted.push(s),
  );
  owner.ensure("/empty");
  assertEquals(owner.values.get("/empty")?.sessionCount, null);
  owner.authority("current");
  assertEquals(owner.values.get("/empty")?.sessionCount, 0);
  const a = entry();
  owner.entry({
    ...a,
    status: "busy",
    activity: { work: { keys: ["run-a"], fresh: true } },
  });
  assertEquals(owner.values.get("/other")?.status, "working");
  finish = 3;
  owner.entry(a);
  assertEquals(owner.values.get("/other")?.status, "finished");
  owner.entry({
    ...entry("tstv1-b"),
    status: "busy",
    activity: { work: { keys: ["run-b"], fresh: true } },
  });
  assertEquals(owner.values.get("/other")?.status, "finished");
  owner.entry({
    ...a,
    attention: { ...a.attention, questions: 1 },
    activity: { inputs: { keys: ["question-a"], fresh: true } },
  });
  assertEquals(owner.values.get("/other")?.status, "blocked");
  seen = 4;
  owner.mark(a.id);
  owner.entry(a);
  assertEquals(owner.values.get("/other")?.unseenCount, 0);
  assertEquals(owner.values.get("/other")?.status, "working");
  owner.authority("stale");
  assertEquals(owner.values.get("/other")?.authority, "stale");
  owner.remove("tstv1-b");
  assertEquals(owner.values.get("/other")?.sessionCount, 1);
  assertEquals(owner.values.get("/other")?.status, "none");
  const before = emitted.length;
  owner.entry(a);
  assertEquals(emitted.length, before);
});

Deno.test("@load project population seeds own counts independently of keyed hydration", () => {
  const owner = new ProjectSummaries(() => ({ seen: 0, finish: 0 }), () => {});
  owner.seed([{
    directory: "/other",
    hasSessions: true,
    sessionCount: 500,
    lastActivity: 42,
    authority: "current",
  }]);
  owner.authority("current");
  assertEquals(owner.values.get("/other")?.sessionCount, 500);
  owner.entry(entry());
  owner.entry(entry("tstv1-b"));
  assertEquals(owner.values.get("/other")?.sessionCount, 500);
  assertEquals(owner.values.get("/other")?.hasSessions, true);
  owner.authority("stale");
  assertEquals(owner.values.get("/other")?.sessionCount, 500);
  assertEquals(owner.values.get("/other")?.authority, "stale");
});

Deno.test("@load population-only identity seeds never revisit acquired session contributions", () => {
  let reads = 0;
  const owner = new ProjectSummaries(() => {
    reads++;
    return { seen: 0, finish: 0 };
  }, () => {});
  const seed = {
    directory: "/tree",
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 1,
    authority: "current" as const,
    identities: [{
      source: "fixture",
      repoID: "p",
      canonicalRoot: "/repo",
      recordedRoot: "/tree",
      inventory: [{ directory: "/tree", kind: "worktree" as const }],
    }],
  };
  owner.seed([seed]);
  owner.entry({ ...entry(), directory: "/tree" });
  reads = 0;
  owner.seed([{ ...seed, sessionCount: 2 }]);
  assertEquals(reads, 0);
  assertEquals(owner.values.get("/tree")?.sessionCount, 2);
});

Deno.test("worktree summaries keep leaf counts and deduplicated repo rollups across nested routing and stale authority", () => {
  const owner = new ProjectSummaries(() => ({ seen: 0, finish: 0 }), () => {});
  owner.seed([
    {
      directory: "/repo",
      hasSessions: true,
      sessionCount: 2,
      lastActivity: 4,
      authority: "current",
      topology: { repoID: "p", canonicalRoot: "/repo", leafDirectory: "/repo" },
    },
    {
      directory: "/trees/one",
      hasSessions: true,
      sessionCount: 3,
      lastActivity: 6,
      authority: "current",
      topology: {
        repoID: "p",
        canonicalRoot: "/repo",
        leafDirectory: "/trees/one",
        parentDirectory: "/repo",
      },
    },
    {
      directory: "/trees/one/src",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: 7,
      authority: "current",
      topology: {
        repoID: "p",
        canonicalRoot: "/repo",
        leafDirectory: "/trees/one",
        parentDirectory: "/repo",
      },
    },
  ]);
  owner.authority("current");
  owner.entry({
    ...entry(),
    directory: "/trees/one/src",
    status: "busy",
    activity: { work: { keys: ["run"], fresh: true } },
  });
  assertEquals(owner.values.get("/trees/one")?.status, "working");
  assertEquals(owner.values.get("/trees/one")?.sessionCount, 4);
  assertEquals(owner.values.get("/trees/one")?.scopes, [
    "/trees/one",
    "/trees/one/src",
  ]);
  assertEquals(owner.values.get("/repo")?.scopes, ["/repo"]);
  assertEquals(owner.values.get("/repo")?.sessionCount, 6);
  assertEquals(owner.values.get("/repo")?.direct?.sessionCount, 2);
  assertEquals(owner.values.get("/repo")?.status, "working");
  assertEquals(owner.leaf("/trees/one/lib", "p"), "/trees/one");
  assertEquals(owner.leaf("/trees/one/lib", "other"), "/trees/one/lib");
  assertEquals(owner.values.has("/trees/one/src"), false);
  owner.authority("stale");
  assertEquals(owner.values.get("/repo")?.status, "none");
  assertEquals(owner.values.get("/repo")?.authority, "stale");
  owner.seed([{
    directory: "/trees/one",
    hasSessions: true,
    sessionCount: 4,
    lastActivity: 7,
    authority: "current",
    topology: {
      repoID: "p",
      canonicalRoot: "/new-repo",
      leafDirectory: "/trees/one",
      parentDirectory: "/new-repo",
    },
  }, {
    directory: "/trees/one/src",
    hasSessions: false,
    sessionCount: 0,
    lastActivity: null,
    authority: "current",
    topology: {
      repoID: "p",
      canonicalRoot: "/new-repo",
      leafDirectory: "/trees/one",
      parentDirectory: "/new-repo",
    },
  }]);
  assertEquals(owner.values.get("/repo")?.status, "none");
  assertEquals(owner.values.get("/repo")?.sessionCount, 2);
  assertEquals(owner.values.get("/new-repo")?.status, "none");
});

Deno.test("topology outlives population-only seeds and inventory removal; empty inventory stays unmaterialized", () => {
  const owner = new ProjectSummaries(() => ({ seen: 0, finish: 0 }), () => {});
  const topology = {
    repoID: "p",
    group: "repo:p",
    canonicalRoot: "/repo",
    leafDirectory: "/tree",
    parentDirectory: "/repo",
  };
  owner.ensure("/tree");
  owner.seed([{
    directory: "/tree",
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 1,
    authority: "current",
    topology,
  }]);
  owner.seed([{
    directory: "/tree",
    hasSessions: false,
    sessionCount: 0,
    lastActivity: null,
    authority: "current",
  }]);
  assertEquals(owner.values.get("/tree")?.topology, topology);
  assertEquals(owner.values.get("/tree")?.sessionCount, 0);
  owner.seed([{
    directory: "/tree",
    hasSessions: false,
    sessionCount: 0,
    lastActivity: null,
    authority: "current",
    topology: null,
  }]);
  assertEquals(owner.values.get("/tree")?.topology, topology);
  assertEquals(owner.values.get("/tree")?.availability, "unknown");
  owner.seed([{
    directory: "/empty",
    hasSessions: false,
    sessionCount: 0,
    lastActivity: null,
    authority: "current",
    topology: {
      repoID: "empty",
      canonicalRoot: "/empty",
      leafDirectory: "/empty",
    },
  }]);
  assertEquals(owner.values.has("/empty"), false);
  owner.ensure("/empty");
  assertEquals(owner.values.get("/empty")?.topology?.repoID, "empty");
});

Deno.test("known nested scopes retain their checkout row and exact source scope after the last native session disappears", () => {
  const owner = new ProjectSummaries(() => ({ seen: 0, finish: 0 }), () => {});
  const topology = {
    repoID: "p",
    canonicalRoot: "/repo",
    leafDirectory: "/tree",
    parentDirectory: "/repo",
  };
  owner.seed([{
    directory: "/tree/src",
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 1,
    authority: "current",
    topology,
  }]);
  owner.ensure("/tree/src");
  owner.seed([{
    directory: "/tree/src",
    hasSessions: false,
    sessionCount: 0,
    lastActivity: null,
    authority: "current",
  }]);
  assertEquals(owner.values.has("/tree/src"), false);
  assertEquals(owner.values.get("/tree")?.scopes, ["/tree", "/tree/src"]);
  assertEquals(owner.values.get("/tree")?.sessionCount, 0);
});

Deno.test("failed identity persistence cannot retire summary contributions or defeat retry", () => {
  let fail = false;
  const identity = new ProjectIdentity({
    list: () => [],
    save: () => {
      if (fail) throw new Error("history unavailable");
    },
  });
  const owner = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
    undefined,
    undefined,
    identity,
  );
  const seed = {
    directory: "/tree/src",
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 1,
    authority: "current" as const,
    identities: [{
      source: "fixture",
      repoID: "p",
      canonicalRoot: "/repo",
      recordedRoot: "/tree",
      inventory: [{ directory: "/tree", kind: "worktree" as const }],
    }],
  };
  owner.seed([seed]);
  const active = {
    ...entry(),
    directory: "/tree/src",
    activity: { work: { keys: ["work"], fresh: true } },
  };
  owner.entry(active);
  const before = structuredClone([...owner.values]);
  const moved = {
    ...seed,
    identities: [{ ...seed.identities[0], canonicalRoot: "/moved" }],
  };
  fail = true;
  assertThrows(() => owner.seed([moved]), Error, "history unavailable");
  assertEquals([...owner.values], before);
  fail = false;
  owner.seed([moved]);
  assertEquals(owner.values.get("/moved")?.status, "working");
  const afterMove = structuredClone([...owner.values]);
  fail = true;
  assertThrows(
    () =>
      owner.entry({ ...active, directory: "/tree/lib", checkoutRoot: "/tree" }),
    Error,
    "history unavailable",
  );
  assertEquals([...owner.values], afterMove);
  fail = false;
  owner.entry({ ...active, directory: "/tree/lib", checkoutRoot: "/tree" });
  assertEquals(owner.values.get("/tree")?.status, "working");
  assertEquals(owner.values.get("/tree")?.sessionCount, 1);
});

Deno.test("canonical relocation republishes retained empty siblings with their new topology", () => {
  const wire = new Map<string, ProjectSummary>();
  const owner = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    (row) => wire.set(row.directory, structuredClone(row)),
    (directory) => wire.delete(directory),
  );
  owner.retain(["/repo", "/one", "/two"]);
  const seed = (directory: string, canonicalRoot: string) => ({
    directory,
    hasSessions: false,
    sessionCount: 0,
    lastActivity: null,
    authority: "current" as const,
    identities: [{
      source: "fixture",
      repoID: "p",
      canonicalRoot,
      recordedRoot: directory,
      inventory: [{ directory, kind: "worktree" as const }],
    }],
  });
  owner.seed([seed("/one", "/repo"), seed("/two", "/repo")]);
  assertEquals(wire.get("/two")?.topology?.parentDirectory, "/repo");
  owner.seed([seed("/one", "/moved")]);
  assertEquals(wire.get("/two")?.topology?.parentDirectory, "/moved");
  assertEquals(wire.get("/two")?.scopes, ["/two"]);
  assertEquals(wire.get("/repo")?.topology?.parentDirectory, undefined);
});

Deno.test("late recorded roots migrate all retained contributions and exact seed scopes before mark or removal", () => {
  let seen = 0;
  const owner = new ProjectSummaries(() => ({ seen, finish: 10 }), () => {});
  owner.seed([{
    directory: "/tree/sub",
    hasSessions: true,
    sessionCount: 2,
    lastActivity: 2,
    authority: "current",
    identities: [{
      source: "fixture",
      repoID: "p",
      canonicalRoot: "/repo",
      recordedRoot: null,
      inventory: [],
    }],
  }]);
  owner.ensure("/tree/sub");
  owner.authority("current");
  const a = {
    ...entry("a"),
    directory: "/tree/sub",
    activity: { work: { keys: ["a"], fresh: true } },
  };
  owner.entry(a);
  owner.entry({ ...entry("b"), directory: "/tree/sub", checkoutRoot: "/tree" });
  assertEquals(
    owner.values.has("/tree/sub"),
    false,
    "resolved stored policy is not an obsolete flat row",
  );
  assertEquals(owner.values.get("/tree")?.status, "finished", "D78");
  assertEquals(owner.values.get("/tree")?.unseenCount, 2);
  assertEquals(owner.values.get("/tree")?.sessionCount, 2);
  assertEquals(owner.values.get("/tree")?.scopes, ["/tree", "/tree/sub"]);
  seen = 10;
  owner.mark("a");
  assertEquals(owner.values.get("/tree")?.unseenCount, 1);
  owner.remove("b");
  assertEquals(owner.values.get("/tree")?.status, "working");
  assertEquals(owner.values.get("/tree")?.unseenCount, 0);
  owner.remove("a");
  assertEquals(owner.values.get("/tree")?.status, "none");
  assertEquals(owner.values.get("/repo")?.status, "none");
});

Deno.test("recorded root migration retains deleted routing metadata without a phantom contribution", () => {
  const owner = new ProjectSummaries(() => ({ seen: 0, finish: 10 }), () => {});
  owner.ensure("/repo");
  owner.authority("current");
  owner.seed([{
    directory: "/tree/sub",
    hasSessions: false,
    sessionCount: 0,
    lastActivity: null,
    authority: "current",
    identities: [{
      source: "fixture",
      repoID: "p",
      canonicalRoot: "/repo",
      recordedRoot: null,
      inventory: [],
    }],
  }]);
  owner.entry({
    ...entry("deleted"),
    directory: "/tree/sub",
    deleted: { at: 1, how: "provider" },
  });
  owner.entry({
    ...entry("live"),
    directory: "/tree/sub",
    checkoutRoot: "/tree",
  });
  owner.remove("live");
  owner.mark("deleted");
  assertEquals(owner.values.get("/tree")?.hasSessions, false);
  assertEquals(owner.values.get("/tree")?.unseenCount, 0);
  assertEquals(owner.values.get("/tree")?.status, "none");
  assertEquals(owner.values.get("/tree")?.scopes, ["/tree", "/tree/sub"]);
  assertEquals(owner.values.has("/tree/sub"), false);
  owner.remove("deleted");
  assertEquals(owner.values.get("/repo")?.unseenCount, 0);
});
Deno.test("a removed self-claimed checkout is summarized under its repository's archive, and an unknown one fabricates no project", () => {
  const owner = new ProjectSummaries(() => ({ seen: 0, finish: 0 }), () => {});
  const claim = (
    directory: string,
    repository: {
      root: string | null;
      present: boolean;
      evidence: "git" | "name" | "none";
    },
  ) => ({
    directory,
    hasSessions: true,
    sessionCount: 2,
    lastActivity: 1,
    authority: "current" as const,
    identities: [{
      source: "native",
      repoID: directory,
      canonicalRoot: directory,
      recordedRoot: directory,
      inventory: [{ directory, kind: "checkout" as const }],
      repository: { checkout: directory, ...repository },
    }],
  });
  owner.seed([
    claim("/repo", { root: "/repo", present: true, evidence: "git" }),
    claim("/repo.review", { root: "/repo", present: false, evidence: "name" }),
    claim("/lost", { root: null, present: false, evidence: "none" }),
  ]);
  const review = owner.values.get("/repo.review")!;
  assertEquals(review.topology?.parentDirectory, "/repo");
  assertEquals([review.availability, review.archived], ["removed", true]);
  assertEquals(owner.values.get("/repo")?.sessionCount, 4);
  assertEquals(
    owner.values.get("/lost")?.topology?.canonicalRoot,
    "otk:unknown-repository",
  );
  assertEquals(owner.values.has("otk:unknown-repository"), false);
});

Deno.test("active leaves and scopes exclude archived finishes without changing repository population", () => {
  const owner = new ProjectSummaries(() => ({ seen: 0, finish: 0 }), () => {});
  owner.seed(
    ["/wakaba", "/wakaba.goodies-look", "/wakaba.home-domains-look"].map((
      directory,
    ) => ({
      directory,
      hasSessions: true,
      sessionCount: 2,
      lastActivity: 1,
      authority: "current" as const,
      identities: [{
        source: "native",
        repoID: directory,
        canonicalRoot: directory,
        recordedRoot: directory,
        inventory: [{ directory, kind: "checkout" as const }],
        repository: {
          checkout: directory,
          root: "/wakaba",
          present: directory !== "/wakaba.home-domains-look",
          evidence: directory === "/wakaba.home-domains-look"
            ? "name" as const
            : "git" as const,
        },
      }],
    })),
  );
  const acknowledged = {
    repos: new Set<string>(),
    directories: new Set<string>(),
  };
  owner.entry({
    ...entry("live"),
    projectID: "/wakaba.goodies-look",
    directory: "/wakaba.goodies-look/src",
    activity: { terminal: 10 },
  }, acknowledged);
  owner.entry({
    ...entry("old"),
    projectID: "/wakaba.home-domains-look",
    directory: "/wakaba.home-domains-look",
    activity: { terminal: 10 },
  }, acknowledged);
  assertEquals([...owner.activeLeaves("/wakaba")].sort(), [
    "/wakaba",
    "/wakaba.goodies-look",
  ]);
  assertEquals(owner.activeScopes("/wakaba"), [
    "/wakaba",
    "/wakaba.goodies-look",
    "/wakaba.goodies-look/src",
  ]);
  assertEquals(owner.activeLeaves("/wakaba.home-domains-look"), [
    "/wakaba.home-domains-look",
  ]);
  assertEquals([...owner.leaves("/wakaba")].sort(), [
    "/wakaba",
    "/wakaba.goodies-look",
    "/wakaba.home-domains-look",
  ]);
  assertEquals(owner.values.get("/wakaba")?.sessionCount, 6);
  assertEquals(owner.values.get("/wakaba")?.status, "finished");
  assertEquals(owner.values.get("/wakaba")?.unseenCount, 1);
  assertEquals(
    owner.states.get(entityKey("project", "/wakaba"))?.counts.unseen,
    1,
  );
  assertEquals(
    [...owner.states.values().values()].filter((state) =>
      state.kind === "archive"
    ).reduce((sum, state) => sum + state.counts.unseen, 0),
    1,
  );
});

Deno.test("canYieldProjectionRetry bounds sliced retries before atomic fallback", function boundsProjectionRetries() {
  assertEquals(canYieldProjectionRetry(0), true);
  assertEquals(
    canYieldProjectionRetry(MAX_SLICED_PROJECTION_RETRIES - 1),
    true,
  );
  assertEquals(canYieldProjectionRetry(MAX_SLICED_PROJECTION_RETRIES), false);
});

Deno.test("native seed publishes the latest hierarchy under continuous session and retention updates", async function seedNativeUnderChurn() {
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
  );
  // Move one repository with enough sessions to span multiple hierarchy slices.
  const sessionCount = 200;
  const seed: ProjectSeed = {
    directory: "/tree",
    hasSessions: true,
    sessionCount,
    lastActivity: 10,
    authority: "current",
    identities: [{
      source: "native",
      repoID: "p",
      canonicalRoot: "/repo",
      recordedRoot: "/tree",
      inventory: [{ directory: "/tree", kind: "worktree" }],
    }],
  };
  summaries.seed([seed]);
  const live = { ...entry("live-0"), directory: "/tree", timeUpdated: 10 };
  for (let i = 0; i < sessionCount; i++) {
    summaries.entry({ ...live, id: `live-${i}` });
  }

  let tick = 0;
  let stopped = false;
  let churn: Promise<void> | undefined;
  let hierarchy: readonly IndexMetadata[] | undefined;
  // Stop a regressed run by update count so failure does not depend on a timer.
  const current = () => !stopped && tick < 256;
  async function updateBetweenSlices() {
    while (current()) {
      await runServingTurn(() => {
        if (!current()) return;
        tick++;
        summaries.entry({
          ...live,
          title: `Live update ${tick}`,
          timeUpdated: live.timeUpdated + tick,
          status: "busy",
          activity: { work: { keys: ["work"], fresh: true } },
        });
        summaries.ensure(`/extra-${tick % 5}`);
      });
    }
  }

  try {
    await summaries.seedNative(
      [{
        ...seed,
        identities: [{ ...seed.identities![0], canonicalRoot: "/moved" }],
      }],
      summaries.identity.legacyInstance,
      current,
      (affected) => {
        hierarchy = affected;
        stopped = true;
      },
      (name) => {
        if (name === "index:seed-install-end") churn ??= updateBetweenSlices();
      },
    );
    assertEquals(tick > 0, true);
    assertEquals(hierarchy?.length, sessionCount);
    assertEquals(
      hierarchy?.find(({ id }) => id === live.id)?.timeUpdated,
      live.timeUpdated + tick,
    );
    assertEquals(summaries.values.get("/moved")?.status, "working");
  } finally {
    stopped = true;
    await churn;
  }
});

Deno.test("sameSessionTopology compares canonicalRoot, parentDirectory, group, repoID, and nativeGroup", () => {
  const base: ProjectTopology = {
    repoID: "r1",
    group: "repo:r1",
    canonicalRoot: "/repo",
    leafDirectory: "/repo.wt",
    parentDirectory: "/repo",
  };
  assertEquals(sameSessionTopology(undefined, undefined), true);
  assertEquals(sameSessionTopology(base, undefined), false);
  assertEquals(sameSessionTopology(undefined, base), false);
  assertEquals(sameSessionTopology(base, { ...base }), true);
  assertEquals(
    sameSessionTopology(base, { ...base, leafDirectory: "/repo.other" }),
    true,
  );
  assertEquals(
    sameSessionTopology(base, { ...base, canonicalRoot: "/moved" }),
    false,
  );
  assertEquals(
    sameSessionTopology(base, { ...base, parentDirectory: undefined }),
    false,
  );
  assertEquals(
    sameSessionTopology(base, { ...base, group: "github.com/org/repo" }),
    false,
  );
  assertEquals(
    sameSessionTopology(base, { ...base, repoID: "r2" }),
    false,
  );
  assertEquals(
    sameSessionTopology(base, { ...base, nativeGroup: "instance:x" }),
    false,
  );
});

Deno.test("availabilityOnly evidence updates leaf and parent without emitting sessions, republishing unrelated projects, or admitting unrelated roots", () => {
  const published: string[] = [];
  const admitted: { dirs: string[]; revised: string[] }[] = [];
  const identity = new ProjectIdentity();
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    (row) => published.push(row.directory),
    () => {},
    undefined,
    identity,
    undefined,
    undefined,
    undefined,
    (dirs, revised) => {
      admitted.push({ dirs: [...dirs], revised: [...revised ?? []] });
    },
  );
  summaries.seed([
    {
      directory: "/repo",
      sessionCount: 1,
      lastActivity: 10,
      hasSessions: true,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r1",
        canonicalRoot: "/repo",
        recordedRoot: "/repo",
        inventory: [
          { directory: "/repo", kind: "checkout" },
          { directory: "/repo.wt", kind: "worktree" },
        ],
      }],
    },
    {
      directory: "/repo.wt",
      sessionCount: 1,
      lastActivity: 10,
      hasSessions: true,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r1",
        canonicalRoot: "/repo",
        recordedRoot: "/repo.wt",
        inventory: [
          { directory: "/repo", kind: "checkout" },
          { directory: "/repo.wt", kind: "worktree" },
        ],
      }],
    },
    {
      directory: "/unrelated",
      sessionCount: 1,
      lastActivity: 10,
      hasSessions: true,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r2",
        canonicalRoot: "/unrelated",
        recordedRoot: "/unrelated",
        inventory: [{ directory: "/unrelated", kind: "checkout" }],
      }],
    },
  ]);
  summaries.entry({
    ...entry("s-root"),
    directory: "/repo",
    projectID: "r1",
    activity: { terminal: 10 },
  });
  summaries.entry({
    ...entry("s-wt"),
    directory: "/repo.wt",
    projectID: "r1",
    activity: { terminal: 10 },
  });
  // Record Git repository once (topology-affecting) so next transition is availabilityOnly.
  summaries.evidence(
    identity.reconcileEvidenceBatch([
      {
        directory: "/repo.wt",
        repository: {
          checkout: "/repo.wt",
          root: "/repo",
          present: true,
          evidence: "git",
        },
      },
      {
        directory: "/unrelated",
        repository: {
          checkout: "/unrelated",
          root: "/unrelated",
          present: true,
          evidence: "git",
          remote: null,
        },
      },
    ]),
  );

  published.length = 0;
  admitted.length = 0;
  const change = identity.reconcileEvidenceBatch([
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
  assertEquals(change.availabilityOnly, true);
  const emitted = summaries.evidence(change);
  assertEquals(emitted, []);
  assertEquals(summaries.values.get("/repo.wt")?.availability, "removed");
  assertEquals(summaries.values.get("/repo.wt")?.archived, true);
  assertEquals(
    summaries.states.get(entityKey("archive", "r1"))?.counts.finished,
    1,
  );
  assertEquals(published.includes("/unrelated"), false);
  assertEquals(admitted, []);

  // When a checkout with a remote entry becomes present, orderRelevant triggers admit.
  summaries.evidence(
    identity.reconcileEvidenceBatch([
      {
        directory: "/unrelated",
        repository: {
          checkout: "/unrelated",
          root: "/unrelated",
          present: false,
          evidence: "none",
        },
      },
    ]),
  );
  admitted.length = 0;
  const presentChange = identity.reconcileEvidenceBatch([
    {
      directory: "/unrelated",
      repository: {
        checkout: "/unrelated",
        root: "/unrelated",
        present: true,
        evidence: "git",
        remote: null,
      },
    },
  ]);
  assertEquals(presentChange.availabilityOnly, true);
  assertEquals(presentChange.orderRelevant?.has("/unrelated"), true);
  assertEquals(summaries.evidence(presentChange), []);
  assertEquals(admitted, [{ dirs: [], revised: ["/unrelated"] }]);
});

Deno.test("cold-loaded checkout_history leaf not yet in summaries is admitted, archived, and populates parent rollup while excluding non-leaf scope", () => {
  const savedRows = [
    {
      source: "native",
      repoID: "r1",
      scope: "/repo",
      canonicalRoot: "/repo",
      leafDirectory: "/repo",
      kind: "checkout" as const,
      availability: "present" as const,
      proven: true,
      repository: "/repo",
    },
    {
      source: "native",
      repoID: "r1",
      scope: "/repo.wt/sub",
      canonicalRoot: "/repo",
      leafDirectory: "/repo.wt",
      kind: "worktree" as const,
      availability: "removed" as const,
      proven: true,
      repository: "/repo",
    },
  ];
  const identity = new ProjectIdentity({
    list: () => savedRows,
    save: () => {},
  });
  const published: ProjectSummary[] = [];
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    (row) => published.push(row),
    () => {},
    undefined,
    identity,
  );
  // Before evidence: neither /repo nor /repo.wt is in summaries.values.
  assertEquals(summaries.values.has("/repo"), false);
  assertEquals(summaries.values.has("/repo.wt"), false);

  // Confirm persisted "removed" on cold-loaded /repo.wt via availabilityOnly commit.
  const change = identity.reconcileEvidenceBatch([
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
  assertEquals(change.availabilityOnly, true);
  assertEquals(change.directories.has("/repo.wt/sub"), true);
  assertEquals(summaries.evidence(change), []);

  // Non-leaf scope "/repo.wt/sub" must NOT be admitted or published.
  assertEquals(published.some((s) => s.directory === "/repo.wt/sub"), false);
  assertEquals(summaries.values.has("/repo.wt/sub"), false);

  // Leaf "/repo.wt" was published with archived=true, and parent "/repo" was expanded
  // into dirty, populated with /repo.wt in leaves, and retained in summaries.values.
  const wtPublished = published.find((s) => s.directory === "/repo.wt");
  assertEquals(wtPublished?.availability, "removed");
  assertEquals(wtPublished?.archived, true);
  assertEquals(summaries.values.has("/repo"), true);
  assertEquals(summaries.leaves("/repo").includes("/repo.wt"), true);

  // When a cold-loaded leaf is retained via admit on first publish (deferred, as in InboxFeature),
  // it also stays in summaries.values and populates the EntityStates archive.
  const identity2 = new ProjectIdentity({
    list: () => savedRows,
    save: () => {},
  });
  const admittedCold: string[] = [];
  const retainedSummaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
    () => {},
    undefined,
    identity2,
    undefined,
    undefined,
    undefined,
    (dirs) => {
      for (const d of dirs) admittedCold.push(d);
    },
  );
  const change2 = identity2.reconcileEvidenceBatch([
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
  assertEquals(change2.availabilityOnly, true);
  assertEquals(retainedSummaries.evidence(change2), []);
  assertEquals(admittedCold.includes("/repo.wt"), true);
  assertEquals(admittedCold.includes("/repo"), true);
  assertEquals(admittedCold.includes("/repo.wt/sub"), false);
  retainedSummaries.retain(admittedCold);
  assertEquals(retainedSummaries.values.get("/repo.wt")?.archived, true);
  assertEquals(
    retainedSummaries.states.get(entityKey("archive", "r1"))?.kind,
    "archive",
  );
});

Deno.test("topology-affecting evidence on one worktree emits only sessions in the changed leaf", () => {
  const identity = new ProjectIdentity();
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
    () => {},
    undefined,
    identity,
  );
  summaries.seed([
    {
      directory: "/repo",
      sessionCount: 1,
      lastActivity: 10,
      hasSessions: true,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r1",
        canonicalRoot: "/repo",
        recordedRoot: "/repo",
        inventory: [
          { directory: "/repo", kind: "checkout" },
          { directory: "/repo.w1", kind: "worktree" },
          { directory: "/repo.w2", kind: "worktree" },
        ],
      }],
    },
    {
      directory: "/repo.w1",
      sessionCount: 1,
      lastActivity: 10,
      hasSessions: true,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r1",
        canonicalRoot: "/repo",
        recordedRoot: "/repo.w1",
        inventory: [
          { directory: "/repo", kind: "checkout" },
          { directory: "/repo.w1", kind: "worktree" },
          { directory: "/repo.w2", kind: "worktree" },
        ],
      }],
    },
    {
      directory: "/repo.w2",
      sessionCount: 1,
      lastActivity: 10,
      hasSessions: true,
      authority: "current",
      identities: [{
        source: "native",
        repoID: "r1",
        canonicalRoot: "/repo",
        recordedRoot: "/repo.w2",
        inventory: [
          { directory: "/repo", kind: "checkout" },
          { directory: "/repo.w1", kind: "worktree" },
          { directory: "/repo.w2", kind: "worktree" },
        ],
      }],
    },
  ]);
  summaries.entry({ ...entry("s-root"), directory: "/repo", projectID: "r1" });
  summaries.entry({ ...entry("s-w1"), directory: "/repo.w1", projectID: "r1" });
  summaries.entry({ ...entry("s-w2"), directory: "/repo.w2", projectID: "r1" });

  // Topology-affecting evidence moves ONLY /repo.w1 to a different repository root "/other".
  const change = identity.reconcileEvidenceBatch([
    {
      directory: "/repo.w1",
      repository: {
        checkout: "/repo.w1",
        root: "/other",
        present: true,
        evidence: "git",
      },
    },
  ]);
  assertEquals(change.availabilityOnly, undefined);
  const emitted = summaries.evidence(change);
  assertEquals(emitted.map((e) => e.id), ["s-w1"]);
});
