// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  projectStatusMigrations,
  ProjectStatusStore,
  ProjectTemplates,
  projectTemplatesMigrations,
  Seen,
  seenMigrations,
  SessionOwners,
  sessionOwnersMigrations,
  StorageFailure,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import {
  createEdgeSettler,
  PRE_READY_UNSEEN_LIMIT,
  startInstance,
} from "../../../core/service.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import type { Harness, HarnessSink } from "@otk/harness";
import {
  entityKey,
  INBOX_PACKET_BYTES,
  type IndexMetadata,
  type ProjectStatus,
} from "@otk/protocol";
import {
  clampProjectStateTime,
  decideProjectStateSince,
  firstStartNoneTime,
  liveTransitionTime,
  parseStoredProjectStates,
  pendingEventTime,
  projectEventTime,
  type ProjectStateEvents,
  type ProjectStateTracker,
  settledNoneTime,
  staleRealEventTime,
  type StoredProjectState,
} from "../../../core/index/project-state-since.ts";
import {
  entityPublishesInSnapshot,
  InboxFeature,
} from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { fixture } from "../../support/config.ts";
import { ManualClock } from "../../support/manual-clock.ts";
import { test } from "../../support/resources.ts";

function session(
  id: string,
  directory: string,
  patch: Partial<IndexMetadata> = {},
): IndexMetadata {
  return {
    id,
    directory,
    projectID: "p",
    title: id,
    timeCreated: 100,
    timeUpdated: 100,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...patch,
  };
}

function makeClock(startWall: number) {
  let wall = startWall;
  const manual = new ManualClock();
  return {
    clock: {
      now: () => manual.now(),
      wallNow: () => wall,
      set: (run: () => void, delay: number) => manual.set(run, delay),
      clear: (timer: unknown) => manual.clear(timer),
    },
    setWall(next: number) {
      wall = next;
    },
    advance(ms: number) {
      wall += ms;
      manual.advanceTo(manual.now() + ms);
    },
  };
}

Deno.test("project-state-since pure helpers enforce clamping, event times, first-start and settled-none fallbacks", () => {
  assertEquals(clampProjectStateTime(undefined, 1000), undefined);
  assertEquals(clampProjectStateTime(0, 1000), undefined);
  assertEquals(clampProjectStateTime(-10, 1000), undefined);
  assertEquals(clampProjectStateTime(500, 1000), 500);
  assertEquals(clampProjectStateTime(2500, 1000), 1000);

  assertEquals(
    projectEventTime("working", { runStartedAt: 400 }, 1000),
    400,
  );
  assertEquals(
    projectEventTime("working", { runStartedAt: 5000 }, 1000),
    1000,
  );
  assertEquals(projectEventTime("working", {}, 1000), 1000);
  assertEquals(
    projectEventTime("finished", { latestFinish: 800 }, 1000),
    800,
  );
  assertEquals(projectEventTime("blocked", {}, 1000), 1000);
  assertEquals(projectEventTime("dependencies", {}, 1000), 1000);
  assertEquals(projectEventTime("none", {}, 1000), 1000);

  assertEquals(
    pendingEventTime("working", { runStartedAt: 400 }, 1000),
    400,
  );
  assertEquals(pendingEventTime("working", {}, 1000), undefined);
  assertEquals(
    pendingEventTime("finished", { latestFinish: 700 }, 1000),
    700,
  );
  assertEquals(pendingEventTime("blocked", {}, 1000), undefined);
  assertEquals(pendingEventTime("none", {}, 1000), undefined);

  assertEquals(
    firstStartNoneTime({ knownFinish: 700, lastActivity: 900 }, 1000),
    700,
  );
  assertEquals(firstStartNoneTime({ lastActivity: 900 }, 1000), 900);
  assertEquals(firstStartNoneTime({}, 1000), undefined);

  assertEquals(
    parseStoredProjectStates(
      new Map([
        ["/ok", { state: "working", since: 500 }],
        ["/bad-state", { state: "bogus", since: 500 }],
        ["/bad-time", { state: "none", since: 0 }],
      ]),
    ),
    new Map([["/ok", { state: "working", since: 500 }]]),
  );

  assertEquals(
    settledNoneTime(500, { knownFinish: 800, lastActivity: 900 }, 1000),
    800,
  );
  assertEquals(
    settledNoneTime(500, { knownFinish: 400, lastActivity: 900 }, 1000),
    900,
  );
  assertEquals(
    settledNoneTime(500, { knownFinish: 400, lastActivity: 450 }, 1000),
    500,
  );
  assertEquals(settledNoneTime(500, {}, 1000), 500);

  assertEquals(
    staleRealEventTime("working", "none", 1000, { runStartedAt: 2000 }, 3000),
    2000,
  );
  assertEquals(
    staleRealEventTime(
      "working",
      "blocked",
      2000,
      { runStartedAt: 1000 },
      3000,
    ),
    undefined,
  );
  assertEquals(
    staleRealEventTime(
      "finished",
      "working",
      1000,
      { latestFinish: 2500 },
      3000,
    ),
    2500,
  );
  assertEquals(
    staleRealEventTime("blocked", "working", 1000, {}, 3000),
    3000,
  );
  assertEquals(
    staleRealEventTime("blocked", "blocked", 1000, {}, 3000),
    undefined,
  );

  // Stale authority preserves stored row and knownSince with no write.
  const staleRes = decideProjectStateSince({
    state: "none",
    tracker: {
      stored: { state: "blocked", since: 500 },
      pending: false,
      knownState: "blocked",
      knownSince: 500,
    },
    events: {},
    stale: true,
    settling: false,
    now: 2000,
  });
  assertEquals(staleRes.persist, undefined);
  assertEquals(staleRes.stateSince, 500);
  assertEquals(staleRes.tracker.pending, true);
  assertEquals(staleRes.tracker.stored, { state: "blocked", since: 500 });
});

function createInboxEnv(
  dir: string,
  user: string | (() => string),
  clock: ReturnType<typeof makeClock>["clock"],
  options?: { observerError?: (error: unknown) => void },
) {
  const db = new OtkDb(dir, [
    projectsMigrations,
    projectStatusMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    sessionOwnersMigrations,
  ], {
    busyms: 5000,
    backgroundCheckpoint: false,
    observerError: options?.observerError,
  });
  const statusStore = new ProjectStatusStore(db);
  let writes = 0;
  const origSet = statusStore.set.bind(statusStore);
  statusStore.set = (u, d, s, t, tx) => {
    writes++;
    return origSet(u, d, s, t, tx);
  };
  const stores = {
    projects: new Projects(db, () => clock.wallNow!()),
    projectStatus: statusStore,
    tasks: new Tasks(db),
    seen: new Seen(db, () => clock.wallNow!()),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const sessionOwners = new SessionOwners(db);
  const ownership = new OwnershipMap(sessionOwners, () => {});
  index.bindProjectOwners(ownership, "host");
  return {
    db,
    stores,
    index,
    ownership: {
      claim: (id: string, owner: string) => sessionOwners.claim(owner, [id], 1),
    },
    statusStore,
    writes: () => writes,
    resetWrites: () => {
      writes = 0;
    },
    open() {
      return new InboxFeature(
        stores,
        index,
        user,
        () => Promise.resolve([]),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        clock,
      );
    },
  };
}

test("live transitions record event times, ignore same-state count/subproject/extra-finish changes, and survive restart with zero writes", async () => {
  const dir = await fixture();
  const timer = makeClock(10_000);
  const env1 = createInboxEnv(dir, "local", timer.clock);
  env1.stores.projects.add("local", "/p-work");
  env1.stores.projects.add("local", "/p-block");
  env1.stores.projects.add("local", "/p-fin");
  env1.stores.projects.add("local", "/p-dep");
  env1.stores.projects.add("local", "/p-none");
  const f1 = env1.open();
  try {
    // 1. Working uses runStartedAt (clamped <= now).
    env1.index.upsert(
      session("s-work-1", "/p-work", {
        status: "busy",
        activity: {
          work: {
            keys: ["run-1"],
            fresh: true,
            items: [{
              id: "run-1",
              kind: "execution",
              label: "Run",
              title: "r1",
              startedAt: 8_000,
            }],
          },
        },
      }),
    );
    assertEquals(
      f1.states.get(entityKey("project", "/p-work"))?.stateSince,
      8_000,
    );
    // Second run starting later while already working does not touch stateSince.
    timer.setWall(12_000);
    env1.index.upsert(
      session("s-work-2", "/p-work", {
        status: "busy",
        activity: {
          work: {
            keys: ["run-2"],
            fresh: true,
            items: [{
              id: "run-2",
              kind: "execution",
              label: "Run",
              title: "r2",
              startedAt: 11_000,
            }],
          },
        },
      }),
    );
    assertEquals(
      f1.states.get(entityKey("project", "/p-work"))?.stateSince,
      8_000,
    );

    // 2. Blocked uses now when first seen.
    timer.setWall(15_000);
    env1.index.upsert(
      session("s-block", "/p-block", {
        status: "busy",
        activity: {
          work: { keys: ["run-b"], fresh: true },
          inputs: { keys: ["q-1"], fresh: true },
        },
      }),
    );
    assertEquals(
      f1.states.get(entityKey("project", "/p-block"))?.stateSince,
      15_000,
    );

    // 3. Finished uses latest finish; a second finish while already finished does not move it.
    timer.setWall(20_000);
    env1.index.upsert(
      session("s-fin-1", "/p-fin", {
        status: "idle",
        activity: { terminal: 18_000, outcome: "succeeded" },
      }),
    );
    assertEquals(
      f1.states.get(entityKey("project", "/p-fin"))?.stateSince,
      18_000,
    );
    timer.setWall(22_000);
    env1.index.upsert(
      session("s-fin-2", "/p-fin", {
        status: "idle",
        activity: { terminal: 21_000, outcome: "succeeded" },
      }),
    );
    assertEquals(
      f1.states.get(entityKey("project", "/p-fin"))?.stateSince,
      18_000,
    );

    // 4. Dependencies uses transition time.
    timer.setWall(25_000);
    f1.summaries.terminalDependencies(new Map([["/p-dep", 1]]));
    assertEquals(
      f1.states.get(entityKey("project", "/p-dep"))?.state,
      "dependencies",
    );
    assertEquals(
      f1.states.get(entityKey("project", "/p-dep"))?.stateSince,
      25_000,
    );

    // 5. Transition finished -> none records now.
    timer.setWall(30_000);
    env1.index.upsert(
      session("s-none", "/p-none", {
        status: "idle",
        activity: { terminal: 28_000, outcome: "succeeded" },
      }),
    );
    assertEquals(
      f1.states.get(entityKey("project", "/p-none"))?.stateSince,
      28_000,
    );
    timer.setWall(35_000);
    env1.stores.seen.acknowledge("local", "s-none", 28_000);
    assertEquals(
      f1.states.get(entityKey("project", "/p-none"))?.state,
      "none",
    );
    assertEquals(
      f1.states.get(entityKey("project", "/p-none"))?.stateSince,
      35_000,
    );
  } finally {
    f1.close();
    await env1.db.close();
  }

  // Restart at t = 100_000: nothing changed -> all 5 keep stored times with ZERO writes!
  timer.setWall(100_000);
  const env2 = createInboxEnv(dir, "local", timer.clock);
  const f2 = env2.open();
  try {
    env2.resetWrites();
    f2.instanceConnection(env2.index.defaultInstance, "connecting");
    f2.summaries.terminalDependencies(new Map([["/p-dep", 1]]));

    // Before facts arrive: non-none projects keep stored row pending, no made-up time.
    assertEquals(
      f2.states.get(entityKey("project", "/p-work"))?.stateSince,
      undefined,
    );
    assertEquals(
      f2.states.get(entityKey("project", "/p-block"))?.stateSince,
      undefined,
    );
    assertEquals(
      f2.states.get(entityKey("project", "/p-fin"))?.stateSince,
      undefined,
    );
    assertEquals(
      f2.states.get(entityKey("project", "/p-dep"))?.stateSince,
      25_000,
    );
    assertEquals(
      f2.states.get(entityKey("project", "/p-none"))?.stateSince,
      35_000,
    );

    // Replay same active states on restart.
    env2.index.upsert(
      session("s-work-1", "/p-work", {
        status: "busy",
        activity: {
          work: {
            keys: ["run-1"],
            fresh: true,
            items: [{
              id: "run-1",
              kind: "execution",
              label: "Run",
              title: "r1",
              startedAt: 8_000,
            }],
          },
        },
      }),
    );
    // Blocked arrives first as working (question coverage not yet complete), then blocked.
    env2.index.upsert(
      session("s-block", "/p-block", {
        status: "busy",
        activity: {
          work: {
            keys: ["run-b"],
            fresh: true,
            items: [{
              id: "run-b",
              kind: "execution",
              label: "Run",
              title: "rb",
              startedAt: 14_000,
            }],
          },
        },
      }),
    );
    // While settling & showing working, shows run's own start without overwriting stored blocked.
    assertEquals(
      f2.states.get(entityKey("project", "/p-block"))?.stateSince,
      14_000,
    );
    assertEquals(env2.writes(), 0);

    // Question coverage completes -> blocked restores stored 15_000.
    env2.index.upsert(
      session("s-block", "/p-block", {
        status: "busy",
        activity: {
          work: { keys: ["run-b"], fresh: true },
          inputs: { keys: ["q-1"], fresh: true },
        },
      }),
    );
    await f2.restoreUnseenProjects(
      env2.index.defaultInstance,
      [{ id: "s-fin-1", directory: "/p-fin", projectID: "p" }],
      () => true,
    );
    f2.unseenRestored(env2.index.defaultInstance);
    f2.bootstrapComplete(env2.index.defaultInstance);

    assertEquals(
      f2.states.get(entityKey("project", "/p-work"))?.stateSince,
      8_000,
    );
    assertEquals(
      f2.states.get(entityKey("project", "/p-block"))?.stateSince,
      15_000,
    );
    assertEquals(
      f2.states.get(entityKey("project", "/p-fin"))?.stateSince,
      18_000,
    );
    assertEquals(
      f2.states.get(entityKey("project", "/p-dep"))?.stateSince,
      25_000,
    );
    assertEquals(
      f2.states.get(entityKey("project", "/p-none"))?.stateSince,
      35_000,
    );
    assertEquals(env2.writes(), 0);
  } finally {
    f2.close();
    await env2.db.close();
  }
});

test("restart preserves blocked across 2s permission grace and finished across intermediate working", async () => {
  const dir = await fixture();
  const timer = makeClock(50_000);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/p-perm");
  env.stores.projects.add("local", "/p-mix");
  env.statusStore.set("local", "/p-perm", "blocked", 10_000);
  env.statusStore.set("local", "/p-mix", "finished", 20_000);
  env.stores.finishes.observe("s-fin", 22_000);
  env.resetWrites();

  const feature = env.open();
  try {
    feature.instanceConnection(env.index.defaultInstance, "connecting");
    // Permission-blocked session arrives busy with permission in 2s grace window.
    env.index.upsert(
      session("s-perm", "/p-perm", {
        status: "busy",
        activity: {
          work: {
            keys: ["run-p"],
            fresh: true,
            items: [{
              id: "run-p",
              kind: "execution",
              label: "Run",
              title: "rp",
              startedAt: 9_000,
            }],
          },
          permissions: { keys: ["perm-1"], fresh: true },
        },
      }),
    );
    // Mixed project has a busy session arriving before restoreUnseen restores s-fin.
    env.index.upsert(
      session("s-busy", "/p-mix", {
        status: "busy",
        activity: {
          work: {
            keys: ["run-m"],
            fresh: true,
            items: [{
              id: "run-m",
              kind: "execution",
              label: "Run",
              title: "rm",
              startedAt: 40_000,
            }],
          },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-perm"))?.state,
      "working",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-mix"))?.state,
      "working",
    );
    assertEquals(env.writes(), 0);

    // Unseen finish arrives -> /p-mix returns to finished with stored 20_000.
    await feature.restoreUnseenProjects(
      env.index.defaultInstance,
      [{ id: "s-fin", directory: "/p-mix", projectID: "p" }],
      () => true,
    );
    feature.unseenRestored(env.index.defaultInstance);
    feature.bootstrapComplete(env.index.defaultInstance);

    // Even after bootstrapComplete, /p-perm is STILL in its 2s permission grace -> no write!
    assertEquals(
      feature.states.get(entityKey("project", "/p-mix"))?.stateSince,
      20_000,
    );
    assertEquals(env.writes(), 0);

    // Advance past 2000ms permission grace -> /p-perm becomes blocked with stored 10_000, 0 writes!
    timer.advance(2_100);
    assertEquals(
      feature.states.get(entityKey("project", "/p-perm"))?.state,
      "blocked",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-perm"))?.stateSince,
      10_000,
    );
    assertEquals(env.writes(), 0);
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("project that went quiet while server was down settles to none and a new run days later uses the new start", async () => {
  const dir = await fixture();
  const day1 = 1_000_000;
  const day2 = 2_000_000;
  const day5 = 5_000_000;
  const timer = makeClock(day2);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/p-no-ev");
  env.stores.projects.add("local", "/p-act");
  env.statusStore.set("local", "/p-no-ev", "working", day1);
  env.statusStore.set("local", "/p-act", "working", day1);
  env.resetWrites();

  const feature = env.open();
  try {
    feature.instanceConnection(env.index.defaultInstance, "connecting");
    env.index.projectSeeds([{
      directory: "/p-no-ev",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: day1 - 100,
      authority: "current",
    }, {
      directory: "/p-act",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: day1 + 50_000,
      authority: "current",
    }], env.index.defaultInstance);
    feature.unseenRestored(env.index.defaultInstance);
    feature.bootstrapComplete(env.index.defaultInstance);

    // /p-no-ev has no evidence after day1 -> keeps stored day1 (NOT day2/now!), stored as none.
    assertEquals(
      feature.states.get(entityKey("project", "/p-no-ev"))?.state,
      "none",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-no-ev"))?.stateSince,
      day1,
    );
    assertEquals(env.statusStore.list("local").get("/p-no-ev"), {
      state: "none",
      since: day1,
    });
    // /p-act has lastActivity after day1 -> uses lastActivity.
    assertEquals(
      feature.states.get(entityKey("project", "/p-act"))?.stateSince,
      day1 + 50_000,
    );
    assertEquals(env.statusStore.list("local").get("/p-act"), {
      state: "none",
      since: day1 + 50_000,
    });

    // Days later, a brand-new working run starts -> uses the new run's start, NEVER day1!
    timer.setWall(day5);
    env.index.upsert(
      session("s-new", "/p-no-ev", {
        status: "busy",
        activity: {
          work: {
            keys: ["run-new"],
            fresh: true,
            items: [{
              id: "run-new",
              kind: "execution",
              label: "Run",
              title: "new",
              startedAt: day5 - 5_000,
            }],
          },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-no-ev"))?.stateSince,
      day5 - 5_000,
    );
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("native disconnect and reconnect does not overwrite blocked time or write on stale authority", async () => {
  const dir = await fixture();
  const timer = makeClock(20_000);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/p");
  const feature = env.open();
  try {
    env.index.upsert(
      session("s1", "/p", {
        status: "busy",
        activity: {
          work: { keys: ["r1"], fresh: true },
          inputs: { keys: ["q1"], fresh: true },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p"))?.stateSince,
      20_000,
    );
    env.resetWrites();

    // Native disconnects -> authority goes stale -> lamp drops to none, no write, keeps time.
    timer.setWall(50_000);
    feature.instanceConnection(env.index.defaultInstance, "reconnecting");
    env.index.projectAuthority("stale", env.index.defaultInstance);
    assertEquals(feature.states.get(entityKey("project", "/p"))?.state, "none");
    assertEquals(
      feature.states.get(entityKey("project", "/p"))?.stateSince,
      20_000,
    );
    assertEquals(env.writes(), 0);
    assertEquals(env.statusStore.list("local").get("/p"), {
      state: "blocked",
      since: 20_000,
    });

    // Reconnect -> authority returns current -> working -> blocked -> restores 20_000, 0 writes.
    timer.setWall(60_000);
    env.index.projectAuthority("current", env.index.defaultInstance);
    feature.unseenRestored(env.index.defaultInstance);
    feature.bootstrapComplete(env.index.defaultInstance);
    assertEquals(
      feature.states.get(entityKey("project", "/p"))?.state,
      "blocked",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p"))?.stateSince,
      20_000,
    );
    assertEquals(env.writes(), 0);
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("first start with no stored rows backfills none from finish then lastActivity, and leaves empty projects without time", async () => {
  const dir = await fixture();
  const timer = makeClock(90_000);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/p-fin-seen");
  env.stores.projects.add("local", "/p-seed");
  env.stores.projects.add("local", "/p-empty");
  env.stores.finishes.observe("s-seen", 70_000);
  env.stores.seen.acknowledge("local", "s-seen", 70_000);
  env.stores.tasks.create("/p-fin-seen", "T", ["s-seen"]);
  env.resetWrites();

  const feature = env.open();
  try {
    // /p-fin-seen knows its task's seen finish -> 70_000 (not lastVisit 90_000).
    assertEquals(
      feature.states.get(entityKey("project", "/p-fin-seen"))?.stateSince,
      70_000,
    );
    // /p-seed has no seeds yet -> undefined until seeds arrive.
    assertEquals(
      feature.states.get(entityKey("project", "/p-seed"))?.stateSince,
      undefined,
    );
    // /p-empty has no sessions -> undefined (never visit time, never now).
    assertEquals(
      feature.states.get(entityKey("project", "/p-empty"))?.stateSince,
      undefined,
    );

    env.index.projectSeeds([
      {
        directory: "/p-seed",
        hasSessions: true,
        sessionCount: 3,
        lastActivity: 55_000,
        authority: "current",
      },
      {
        directory: "/p-empty",
        hasSessions: false,
        sessionCount: 0,
        lastActivity: null,
        authority: "current",
      },
    ], env.index.defaultInstance);
    assertEquals(
      feature.states.get(entityKey("project", "/p-seed"))?.stateSince,
      55_000,
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-empty"))?.stateSince,
      undefined,
    );
    // Addendum B5 #3: first-start none with known time is stored so a restart
    // keeps it; empty projects with no known time stay unstored.
    assertEquals(env.statusStore.list("local").get("/p-fin-seen"), {
      state: "none",
      since: 70_000,
    });
    assertEquals(env.statusStore.list("local").get("/p-seed"), {
      state: "none",
      since: 55_000,
    });
    assertEquals(env.statusStore.list("local").get("/p-empty"), undefined);
    assertEquals(env.writes(), 2);
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("two users with different seen marks keep independent persisted stateSince values", async () => {
  const dir = await fixture();
  let activeUser = "alice";
  const timer = makeClock(50_000);
  const env = createInboxEnv(dir, () => activeUser, timer.clock);
  env.stores.projects.add("alice", "/shared");
  env.stores.projects.add("bob", "/shared");
  env.stores.finishes.observe("s1", 40_000);
  const feature = env.open();
  try {
    env.index.upsert(
      session("s1", "/shared", {
        status: "idle",
        activity: { terminal: 40_000, outcome: "succeeded" },
      }),
    );
    // Alice has not seen s1 -> finished since 40_000.
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.state,
      "finished",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.stateSince,
      40_000,
    );

    // Switch to bob: bob sees s1 at t = 60_000 -> bob becomes none since 60_000.
    timer.setWall(60_000);
    activeUser = "bob";
    feature.get();
    env.stores.seen.acknowledge("bob", "s1", 40_000);
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.state,
      "none",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.stateSince,
      60_000,
    );

    // Switch back to alice -> still finished since 40_000!
    timer.setWall(80_000);
    activeUser = "alice";
    feature.get();
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.state,
      "finished",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.stateSince,
      40_000,
    );
    assertEquals(env.statusStore.list("alice").get("/shared"), {
      state: "finished",
      since: 40_000,
    });
    assertEquals(env.statusStore.list("bob").get("/shared"), {
      state: "none",
      since: 60_000,
    });
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("entityPublishesInSnapshot publishes quiet projects with stateSince and stays bounded at scale", async () => {
  assertEquals(
    entityPublishesInSnapshot({
      kind: "project",
      id: "/quiet",
      state: "none",
      previous: "none",
      counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    }, () => false),
    false,
  );
  assertEquals(
    entityPublishesInSnapshot({
      kind: "project",
      id: "/quiet",
      state: "none",
      previous: "none",
      counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
      stateSince: 1_700_000_000_000,
    }, () => false),
    true,
  );

  // Measure leased snapshot size overhead for 100 quiet projects.
  const dir = await fixture();
  const timer = makeClock(1_700_000_000_000);
  const env = createInboxEnv(dir, "local", timer.clock);
  for (let i = 0; i < 100; i++) {
    env.stores.projects.add("local", `/home/user/Projects/quiet-proj-${i}`);
    env.statusStore.set(
      "local",
      `/home/user/Projects/quiet-proj-${i}`,
      "none",
      1_699_990_000_000 + i * 1000,
    );
  }
  const feature = env.open();
  try {
    const snap = feature.get(
      { epoch: 1, crumbs: [], rows: [] },
      new Set(),
    );
    const entities = snap.entities ?? {};
    const projectEntities = Object.entries(entities).filter(([, v]) =>
      v.kind === "project"
    );
    assertEquals(projectEntities.length, 100);
    const entitiesBytes = new TextEncoder().encode(
      JSON.stringify(entities),
    ).length;
    // ~200 bytes/project -> ~20 KB for 100 quiet projects, well under 64 KiB packet budget.
    assert(
      entitiesBytes < INBOX_PACKET_BYTES,
      `100 quiet project entities took ${entitiesBytes} bytes (budget ${INBOX_PACKET_BYTES})`,
    );
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("B2 #1: a broken or reconnecting second adapter never holds up projects on the healthy default adapter", async () => {
  const dir = await fixture();
  const timer = makeClock(50_000);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/p-host");
  env.stores.projects.add("local", "/p-empty");
  env.stores.projects.add("local", "/p-other");
  env.statusStore.set("local", "/p-host", "working", 10_000);
  env.statusStore.set("local", "/p-other", "blocked", 20_000);
  env.resetWrites();

  const feature = env.open();
  try {
    // Both adapters start connecting; "other" stays stuck / broken from the start.
    feature.instanceConnection("host", "connecting");
    feature.instanceConnection("other", "connecting");
    env.index.projectSeeds([{
      directory: "/p-host",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: 12_000,
      authority: "current",
    }], "host");
    env.index.projectSeeds([{
      directory: "/p-other",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: 20_000,
      authority: "unknown",
    }], "other");

    // "host" finishes startup while "other" never settles.
    feature.unseenRestored("host");
    feature.bootstrapComplete("host");

    // /p-host only uses "host" -> settles to none (lastActivity 12_000 > 10_000) and writes once!
    assertEquals(
      feature.states.get(entityKey("project", "/p-host"))?.stateSince,
      12_000,
    );
    assertEquals(env.statusStore.list("local").get("/p-host"), {
      state: "none",
      since: 12_000,
    });
    assertEquals(env.writes(), 1);

    // A new live run on /p-empty (default instance, no seeds yet) is NOT held up by "other"!
    timer.setWall(60_000);
    env.ownership.claim("s-empty", "host");
    env.index.upsert(
      session("s-empty", "/p-empty", {
        status: "busy",
        activity: {
          work: {
            keys: ["r-e"],
            fresh: true,
            items: [{
              id: "r-e",
              kind: "execution",
              label: "Run",
              title: "re",
              startedAt: 58_000,
            }],
          },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-empty"))?.stateSince,
      58_000,
    );
    assertEquals(env.statusStore.list("local").get("/p-empty"), {
      state: "working",
      since: 58_000,
    });
    assertEquals(env.writes(), 2);

    // /p-other (owned by "other") was still pending until "other" becomes unavailable.
    assertEquals(
      feature.states.get(entityKey("project", "/p-other"))?.stateSince,
      undefined,
    );
    feature.instanceConnection("other", "unavailable");
    // Now "other" is unavailable (not settling, counts as stale) -> /p-other keeps stored time 20_000 with 0 extra writes!
    assertEquals(
      feature.states.get(entityKey("project", "/p-other"))?.stateSince,
      20_000,
    );
    assertEquals(env.writes(), 2);
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("B2 #2a: a stale second adapter never freezes live work, blockers, or finishes on the healthy adapter", async () => {
  const dir = await fixture();
  const day1 = 1_000_000;
  const day4 = 4_000_000;
  const timer = makeClock(day1);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/shared");
  env.statusStore.set("local", "/shared", "none", day1);
  env.resetWrites();

  const feature = env.open();
  try {
    feature.instanceConnection("host", "connecting");
    feature.instanceConnection("other", "connecting");
    env.index.projectSeeds([{
      directory: "/shared",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: day1,
      authority: "current",
    }], "host");
    env.index.projectSeeds([{
      directory: "/shared",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: day1,
      authority: "current",
    }], "other");
    feature.unseenRestored("host");
    feature.bootstrapComplete("host");
    feature.unseenRestored("other");
    feature.bootstrapComplete("other");
    assertEquals(env.writes(), 0);

    // Second adapter drops offline (stale).
    feature.instanceConnection("other", "reconnecting");
    env.index.projectAuthority("stale", "other");
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.stateSince,
      day1,
    );
    assertEquals(env.writes(), 0);

    // Day 4: healthy "host" starts a new run -> must record working at day4 - 5000 (NOT day1!).
    timer.setWall(day4);
    env.ownership.claim("s-host", "host");
    env.index.upsert(
      session("s-host", "/shared", {
        status: "busy",
        activity: {
          work: {
            keys: ["run-4"],
            fresh: true,
            items: [{
              id: "run-4",
              kind: "execution",
              label: "Run",
              title: "r4",
              startedAt: day4 - 5_000,
            }],
          },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.state,
      "working",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.stateSince,
      day4 - 5_000,
    );
    assertEquals(env.writes(), 1);

    // Healthy "host" becomes blocked -> must record blocked at day4 + 10_000!
    timer.setWall(day4 + 10_000);
    env.index.upsert(
      session("s-host", "/shared", {
        status: "busy",
        activity: {
          work: { keys: ["run-4"], fresh: true },
          inputs: { keys: ["q-4"], fresh: true },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.state,
      "blocked",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.stateSince,
      day4 + 10_000,
    );
    assertEquals(env.writes(), 2);

    // Healthy "host" finishes -> must record finished at day4 + 20_000!
    timer.setWall(day4 + 25_000);
    env.index.upsert(
      session("s-host", "/shared", {
        status: "idle",
        activity: { terminal: day4 + 20_000, outcome: "succeeded" },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.state,
      "finished",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/shared"))?.stateSince,
      day4 + 20_000,
    );
    assertEquals(env.writes(), 3);
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("B2 #2b: both adapters dropping and one returning keeps stored time for unchanged state and never pairs mismatched times", async () => {
  const dir = await fixture();
  const timer = makeClock(30_000);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/dual");
  const feature = env.open();
  try {
    env.ownership.claim("s-host", "host");
    env.ownership.claim("s-other", "other");
    // Host has a working session from 10_000; other becomes blocked at 30_000.
    env.index.upsert(
      session("s-host", "/dual", {
        status: "busy",
        activity: {
          work: {
            keys: ["r-h"],
            fresh: true,
            items: [{
              id: "r-h",
              kind: "execution",
              label: "Run",
              title: "rh",
              startedAt: 10_000,
            }],
          },
        },
      }),
    );
    env.index.upsert(
      session("s-other", "/dual", {
        status: "busy",
        activity: {
          work: { keys: ["r-o"], fresh: true },
          inputs: { keys: ["q-o"], fresh: true },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/dual"))?.state,
      "blocked",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/dual"))?.stateSince,
      30_000,
    );
    env.resetWrites();

    // Both drop offline -> lamp goes none, keeps known 30_000, 0 writes.
    timer.setWall(40_000);
    feature.instanceConnection("host", "reconnecting");
    feature.instanceConnection("other", "reconnecting");
    env.index.projectAuthority("stale", "host");
    env.index.projectAuthority("stale", "other");
    assertEquals(
      feature.states.get(entityKey("project", "/dual"))?.state,
      "none",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/dual"))?.stateSince,
      30_000,
    );
    assertEquals(env.writes(), 0);

    // Host comes back with its older working run (10_000 < 30_000) while other stays stale.
    // Must NOT write, and must show working's own event time 10_000 (NOT blocked's 30_000!).
    timer.setWall(50_000);
    env.index.projectAuthority("current", "host");
    feature.unseenRestored("host");
    feature.bootstrapComplete("host");
    assertEquals(
      feature.states.get(entityKey("project", "/dual"))?.state,
      "working",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/dual"))?.stateSince,
      10_000,
    );
    assertEquals(env.writes(), 0);
    assertEquals(env.statusStore.list("local").get("/dual"), {
      state: "blocked",
      since: 30_000,
    });
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("B2 #3: with 2,000 sessions in a project, normal updates never scan knownFinish or lastActivity", async () => {
  const dir = await fixture();
  const timer = makeClock(100_000);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/big");
  const feature = env.open();
  try {
    env.index.publicationPacket(() => {
      for (let i = 0; i < 2000; i++) {
        env.index.upsert(
          session(`s-${i}`, "/big", {
            status: "idle",
            timeUpdated: 50_000 + i,
          }),
        );
      }
    });
    // Start a run so /big is settled in working state.
    env.index.upsert(
      session("s-0", "/big", {
        status: "busy",
        activity: {
          work: {
            keys: ["r-0"],
            fresh: true,
            items: [{
              id: "r-0",
              kind: "execution",
              label: "Run",
              title: "r0",
              startedAt: 99_000,
            }],
          },
        },
      }),
    );

    let residentScans = 0;
    let lastActivityReads = 0;
    const origResidents = feature.summaries.residentSessionIDs.bind(
      feature.summaries,
    );
    feature.summaries.residentSessionIDs = function* (leaves) {
      residentScans++;
      yield* origResidents(leaves);
    };
    const origLastActivity = feature.summaries.lastActivity.bind(
      feature.summaries,
    );
    feature.summaries.lastActivity = (leaves) => {
      lastActivityReads++;
      return origLastActivity(leaves);
    };

    // Streaming updates and live state transitions must NOT call residentSessionIDs or lastActivity.
    for (let i = 1; i <= 5; i++) {
      timer.setWall(100_000 + i * 1000);
      env.index.upsert(
        session("s-0", "/big", {
          title: `Streaming update ${i}`,
          status: "busy",
          activity: {
            work: {
              keys: ["r-0"],
              fresh: true,
              items: [{
                id: "r-0",
                kind: "execution",
                label: "Run",
                title: `r0-${i}`,
                startedAt: 99_000,
              }],
            },
          },
        }),
      );
    }
    env.index.upsert(
      session("s-0", "/big", {
        status: "idle",
        activity: { terminal: 106_000, outcome: "succeeded" },
      }),
    );
    env.stores.seen.acknowledge("local", "s-0", 106_000);

    assertEquals(residentScans, 0);
    assertEquals(lastActivityReads, 0);
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("B2 #5: failed project status writes are reported through db.observerError while updating shown time", async () => {
  const dir = await fixture();
  const timer = makeClock(10_000);
  const reported: unknown[] = [];
  const env = createInboxEnv(dir, "local", timer.clock, {
    observerError: (err) => reported.push(err),
  });
  env.stores.projects.add("local", "/p-fail");
  env.statusStore.set = () => {
    throw new StorageFailure("full", "otk.db", "write", new Error("disk full"));
  };
  const feature = env.open();
  try {
    env.index.upsert(
      session("s-f", "/p-fail", {
        status: "busy",
        activity: {
          work: {
            keys: ["r-f"],
            fresh: true,
            items: [{
              id: "r-f",
              kind: "execution",
              label: "Run",
              title: "rf",
              startedAt: 9_000,
            }],
          },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-fail"))?.stateSince,
      9_000,
    );
    assert(reported.length >= 1);
    assert(reported.every((err) => err instanceof StorageFailure));
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("direct-connected adapters settle immediately while historyStarted adapters wait for bootstrapComplete", async () => {
  const dir1 = await fixture();
  const timer1 = makeClock(50_000);
  const env1 = createInboxEnv(dir1, "local", timer1.clock);
  env1.stores.projects.add("local", "/direct");
  const direct = env1.open();
  try {
    // Direct adapter connects straight to connected without connecting/historyStarted.
    direct.unseenRestored("host");
    direct.instanceConnection("host", "connected");
    env1.ownership.claim("s-direct", "host");
    env1.index.upsert(
      session("s-direct", "/direct", {
        status: "busy",
        activity: { work: { keys: ["r-direct"], fresh: true } },
      }),
    );
    assertEquals(
      direct.states.get(entityKey("project", "/direct"))?.stateSince,
      50_000,
    );
    assertEquals(env1.writes(), 1);
  } finally {
    direct.close();
    await env1.db.close();
  }

  const dir2 = await fixture();
  const timer2 = makeClock(50_000);
  const env2 = createInboxEnv(dir2, "local", timer2.clock);
  env2.stores.projects.add("local", "/gated");
  env2.statusStore.set("local", "/gated", "working", 10_000);
  env2.resetWrites();
  const gated = env2.open();
  try {
    // Adapter signals historyStarted before connecting -> stays settling until bootstrapComplete.
    gated.historyStarted("host");
    env2.index.projectSeeds([{
      directory: "/gated",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: 15_000,
      authority: "current",
    }], "host");
    gated.unseenRestored("host");
    gated.instanceConnection("host", "connected");
    assertEquals(
      gated.states.get(entityKey("project", "/gated"))?.stateSince,
      undefined,
    );
    assertEquals(env2.writes(), 0);

    gated.bootstrapComplete("host");
    assertEquals(
      gated.states.get(entityKey("project", "/gated"))?.stateSince,
      15_000,
    );
    assertEquals(env2.writes(), 1);
  } finally {
    gated.close();
    await env2.db.close();
  }
});

test("Gap 1: finished -> none while a contributing adapter is stale or unavailable records now and stores it", async () => {
  assertEquals(
    staleRealEventTime("none", "finished", 1_000, {}, 5_000, true),
    5_000,
  );
  assertEquals(
    staleRealEventTime("none", "finished", 1_000, {}, 5_000, false),
    undefined,
  );
  assertEquals(
    staleRealEventTime("none", "working", 1_000, {}, 5_000, false),
    undefined,
  );
  assertEquals(
    staleRealEventTime("none", "blocked", 1_000, {}, 5_000, false),
    undefined,
  );

  for (const mode of ["stale", "unavailable"] as const) {
    const dir = await fixture();
    const day1 = 1_000_000;
    const day4 = 4_000_000;
    const timer = makeClock(day1);
    const env = createInboxEnv(dir, "local", timer.clock);
    env.stores.projects.add("local", "/shared");
    const feature = env.open();
    try {
      feature.instanceConnection("host", "connecting");
      feature.instanceConnection("other", "connecting");
      env.ownership.claim("s-host", "host");
      env.index.projectSeeds([{
        directory: "/shared",
        hasSessions: true,
        sessionCount: 1,
        lastActivity: day1,
        authority: "current",
      }], "host");
      env.index.projectSeeds([{
        directory: "/shared",
        hasSessions: true,
        sessionCount: 1,
        lastActivity: day1,
        authority: "current",
      }], "other");
      env.index.upsert(
        session("s-host", "/shared", {
          status: "idle",
          activity: { terminal: day1, outcome: "succeeded" },
        }),
      );
      feature.unseenRestored("host");
      feature.bootstrapComplete("host");
      feature.unseenRestored("other");
      feature.bootstrapComplete("other");
      assertEquals(
        feature.states.get(entityKey("project", "/shared"))?.state,
        "finished",
      );
      assertEquals(
        feature.states.get(entityKey("project", "/shared"))?.stateSince,
        day1,
      );
      env.resetWrites();

      if (mode === "stale") {
        feature.instanceConnection("other", "reconnecting");
        env.index.projectAuthority("stale", "other");
      } else {
        feature.instanceConnection("other", "unavailable");
      }
      assertEquals(
        feature.states.get(entityKey("project", "/shared"))?.state,
        "finished",
      );
      assertEquals(env.writes(), 0);

      // Day 4: user reads / acknowledges the finished session while "other" is stale/unavailable.
      timer.setWall(day4);
      env.stores.seen.acknowledge("local", "s-host", day1);
      assertEquals(
        feature.states.get(entityKey("project", "/shared"))?.state,
        "none",
      );
      assertEquals(
        feature.states.get(entityKey("project", "/shared"))?.stateSince,
        day4,
      );
      assertEquals(env.statusStore.list("local").get("/shared"), {
        state: "none",
        since: day4,
      });
      assertEquals(env.writes(), 1);
    } finally {
      feature.close();
      await env.db.close();
    }
  }
});

test("Gap 2: restoreUnseen failures settle unseenRestored once for the current connection and never for a superseded connection", async () => {
  let edgeCount = 0;
  let edgeCurrent = true;
  const once = createEdgeSettler(() => edgeCurrent, () => {
    edgeCount++;
  });
  once();
  once();
  assertEquals(edgeCount, 1);
  edgeCurrent = false;
  const staleOnce = createEdgeSettler(() => edgeCurrent, () => {
    edgeCount++;
  });
  staleOnce();
  assertEquals(edgeCount, 1);

  const makeStub = (onStart: (sink: HarnessSink) => void): Harness => ({
    core: {
      kind: "stub",
      version: "1",
      start(sink) {
        onStart(sink);
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("unused")),
      listChildren: () => Promise.resolve([]),
      listSessions: () => Promise.reject(new Error("unused")),
      listMessages: () => Promise.reject(new Error("unused")),
      createSession: () => Promise.reject(new Error("unused")),
    },
    capabilities: {},
  });

  // Case A: immediate applyBatch throws -> settles once for current connection.
  {
    const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
      busyms: 5000,
      backgroundCheckpoint: false,
    });
    const ownership = new OwnershipMap(new SessionOwners(db), () => {});
    const index = new IndexStore();
    index.bindProjectOwners(ownership, "host");
    let sink!: HarnessSink;
    const instances = new InstanceRegistry(
      { id: "host", kind: "stub" },
      makeStub((s) => {
        sink = s;
      }),
    );
    const runtime = instances.default;
    Reflect.set(runtime, "digest", {
      bridge: {
        read: () => Promise.reject(new Error("digest unavailable")),
        stop: () => Promise.resolve(),
      },
    });
    let restoredCalls = 0;
    let connectedCalls = 0;
    const transport = {
      broadcast() {},
      transcriptInvalidated() {},
      content() {},
      publishHarness() {},
      connection(state: string) {
        if (state === "connected") connectedCalls++;
      },
    };
    const sources = [{
      listen: () => () => {},
      retainedTerminals: () => ["s-1"],
      restoreUnseenProjects: () => Promise.resolve(),
      unseenRestored: () => {
        restoredCalls++;
      },
    }];
    try {
      await startInstance(runtime, index, ownership, transport, sources, true);
      sink.connection("connected");
      await new Promise((r) => setTimeout(r, 30));
      assertEquals(connectedCalls, 1);
      assertEquals(restoredCalls, 1);
    } finally {
      await runtime.stop();
      await db.close();
    }
  }

  // Case B: deferred background batch throws (> PRE_READY_UNSEEN_LIMIT) -> settles once.
  {
    const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
      busyms: 5000,
      backgroundCheckpoint: false,
    });
    const ownership = new OwnershipMap(new SessionOwners(db), () => {});
    const index = new IndexStore();
    index.bindProjectOwners(ownership, "host");
    let sink!: HarnessSink;
    const instances = new InstanceRegistry(
      { id: "host", kind: "stub" },
      makeStub((s) => {
        sink = s;
      }),
    );
    const runtime = instances.default;
    let readCount = 0;
    Reflect.set(runtime, "digest", {
      bridge: {
        read: () => {
          readCount++;
          if (readCount === 1) return Promise.resolve([]);
          return Promise.reject(new Error("background batch failed"));
        },
        stop: () => Promise.resolve(),
      },
    });
    const ids = Array.from(
      { length: PRE_READY_UNSEEN_LIMIT + 5 },
      (_, i) => `s-${i}`,
    );
    let restoredCalls = 0;
    let connectedCalls = 0;
    const transport = {
      broadcast() {},
      transcriptInvalidated() {},
      content() {},
      publishHarness() {},
      connection(state: string) {
        if (state === "connected") connectedCalls++;
      },
    };
    const sources = [{
      listen: () => () => {},
      retainedTerminals: () => ids,
      restoreUnseenProjects: () => Promise.resolve(),
      unseenRestored: () => {
        restoredCalls++;
      },
    }];
    try {
      await startInstance(runtime, index, ownership, transport, sources, true);
      sink.connection("connected");
      await new Promise((r) => setTimeout(r, 30));
      assertEquals(connectedCalls, 1);
      assertEquals(readCount, 2);
      assertEquals(restoredCalls, 1);
    } finally {
      await runtime.stop();
      await db.close();
    }
  }

  // Case C: immediate batch rejects AFTER connection was superseded -> never fires for old edge.
  {
    const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
      busyms: 5000,
      backgroundCheckpoint: false,
    });
    const ownership = new OwnershipMap(new SessionOwners(db), () => {});
    const index = new IndexStore();
    index.bindProjectOwners(ownership, "host");
    let sink!: HarnessSink;
    const instances = new InstanceRegistry(
      { id: "host", kind: "stub" },
      makeStub((s) => {
        sink = s;
      }),
    );
    const runtime = instances.default;
    const gate = Promise.withResolvers<never>();
    Reflect.set(runtime, "digest", {
      bridge: {
        read: () => gate.promise,
        stop: () => Promise.resolve(),
      },
    });
    let restoredCalls = 0;
    const transport = {
      broadcast() {},
      transcriptInvalidated() {},
      content() {},
      publishHarness() {},
      connection() {},
    };
    const sources = [{
      listen: () => () => {},
      retainedTerminals: () => ["s-1"],
      restoreUnseenProjects: () => Promise.resolve(),
      unseenRestored: () => {
        restoredCalls++;
      },
    }];
    try {
      await startInstance(runtime, index, ownership, transport, sources, true);
      sink.connection("connected");
      sink.connection("reconnecting");
      gate.reject(new Error("late failure on old edge"));
      await new Promise((r) => setTimeout(r, 30));
      assertEquals(restoredCalls, 0);
    } finally {
      await runtime.stop();
      await db.close();
    }
  }
});

test("B3 #1: projects.inactive and all write paths into #project defer status writes until after commit and discard them on rollback", async () => {
  // 1a. Exact reproduction of CodeRabbit Major #5068859082:
  // A project with an unseen finish marked inactive via real RpcRegistry + OtkDb.
  {
    const dir = await fixture();
    const timer = makeClock(50_000);
    const env = createInboxEnv(dir, "local", timer.clock);
    env.stores.projects.add("local", "/p-inactive");
    const feature = env.open();
    try {
      env.index.upsert(
        session("s-fin", "/p-inactive", {
          status: "idle",
          activity: { terminal: 10_000, outcome: "succeeded" },
        }),
      );
      assertEquals(
        feature.states.get(entityKey("project", "/p-inactive"))?.state,
        "finished",
      );
      assertEquals(env.statusStore.list("local").get("/p-inactive"), {
        state: "finished",
        since: 10_000,
      });

      // Trigger a status change inside #observe(..., tx) during projects.inactive.
      // Also include a second session whose finish is observed inside tx so #observe
      // itself recomputes the project while the surrounding localWrite tx is open.
      const rpc = new RpcRegistry({} as Harness, env.db);
      feature.register(rpc);
      timer.setWall(60_000);
      await rpc.dispatch("projects.inactive", {
        directory: "/p-inactive",
        inactive: true,
      });
      assertEquals(
        env.stores.projects.get("local", "/p-inactive").inactive,
        true,
      );
      assertEquals(
        feature.states.get(entityKey("project", "/p-inactive"))?.state,
        "none",
      );
      assertEquals(env.statusStore.list("local").get("/p-inactive"), {
        state: "none",
        since: 60_000,
      });

      // Case 1b: #observe(..., tx) itself triggers persist() while projects.inactive's
      // localWrite tx is STILL open (e.g. project tracker was none/different before
      // #observe runs inside tx, then post-commit seen listener transitions to none).
      env.stores.projects.add("local", "/p-new-fin");
      env.index.upsert(
        session("s-new-fin", "/p-new-fin", {
          status: "idle",
          activity: { terminal: 55_000, outcome: "succeeded" },
        }),
      );
      // Reset tracker to settled "working" so #observe(..., tx) inside projects.inactive
      // transitions working -> finished inside tx (calling persist inside tx!),
      // and then post-commit seen listener transitions finished -> none (superseding it).
      feature.states.loadProjectStates(
        new Map([["/p-new-fin", { state: "working", since: 50_000 }]]),
      );
      feature.unseenRestored("host");
      feature.instanceConnection("host", "connected");
      timer.setWall(70_000);
      await rpc.dispatch("projects.inactive", {
        directory: "/p-new-fin",
        inactive: true,
      });
      assertEquals(
        env.stores.projects.get("local", "/p-new-fin").inactive,
        true,
      );
      assertEquals(env.statusStore.list("local").get("/p-new-fin"), {
        state: "none",
        since: 70_000,
      });
    } finally {
      feature.close();
      await env.db.close();
    }
  }

  // 1c. Every other write path that can reach #project inside or via a store write,
  // plus rollback proof that an aborted write never leaves a status row behind.
  {
    const dir = await fixture();
    const timer = makeClock(10_000);
    const env = createInboxEnv(dir, "local", timer.clock);
    const feature = env.open();
    try {
      // Path: project add + status change inside open db.write + rollback
      env.stores.projects.add("local", "/p-paths");
      env.stores.projects.add("local", "/p-rb");
      env.index.upsert(
        session("s-rb", "/p-rb", {
          status: "idle",
          timeUpdated: 0,
        }),
      );
      assertEquals(env.statusStore.list("local").get("/p-rb"), undefined);
      let rolledBack = false;
      try {
        env.db.write((tx) => {
          env.stores.projects.visit("local", "/p-rb", tx);
          feature.states.session(
            session("s-rb", "/p-rb", {
              status: "busy",
              activity: {
                work: {
                  keys: ["r-rb"],
                  fresh: true,
                  items: [{
                    id: "r-rb",
                    kind: "execution",
                    label: "Run",
                    title: "rb",
                    startedAt: 9_000,
                  }],
                },
              },
            }),
            0,
            0,
          );
          throw new Error("force rollback");
        });
      } catch (e) {
        rolledBack = e instanceof Error && e.message === "force rollback";
      }
      assertEquals(rolledBack, true);
      assertEquals(env.statusStore.list("local").get("/p-rb"), undefined);

      // Next committed write on an unrelated project must NOT flush the discarded batch
      // when /p-rb itself is not re-observed (only a re-observation of /p-rb stores it).
      env.db.write((tx) => {
        env.stores.projects.visit("local", "/p-paths", tx);
      });
      assertEquals(env.statusStore.list("local").get("/p-rb"), undefined);
      env.db.write((tx) => {
        env.stores.projects.add("local", "/p-unrelated", tx);
      });

      // Path: multiple status transitions inside one open db.write coalesce into ONE write after commit
      env.index.upsert(
        session("s-1", "/p-paths", {
          status: "idle",
          timeUpdated: 0,
        }),
      );
      timer.setWall(20_000);
      env.resetWrites();
      env.db.write((tx) => {
        env.stores.projects.visit("local", "/p-paths", tx);
        feature.states.session(
          session("s-1", "/p-paths", {
            status: "busy",
            activity: {
              work: {
                keys: ["r-1"],
                fresh: true,
                items: [{
                  id: "r-1",
                  kind: "execution",
                  label: "Run",
                  title: "r1",
                  startedAt: 18_000,
                }],
              },
            },
          }),
          0,
          0,
        );
        feature.states.session(
          session("s-1", "/p-paths", {
            status: "idle",
            activity: { terminal: 19_500, outcome: "succeeded" },
          }),
          0,
          19_500,
        );
      });
      assertEquals(env.statusStore.list("local").get("/p-paths"), {
        state: "finished",
        since: 19_500,
      });
      // Coalesced to one write after commit (not two).
      assertEquals(env.writes(), 1);
      // Sync index with s-1's finished state so seen.acknowledge refreshes it.
      env.index.upsert(
        session("s-1", "/p-paths", {
          status: "idle",
          activity: { terminal: 19_500, outcome: "succeeded" },
        }),
      );

      // Path: acknowledge (seen.acknowledge) + rollback
      timer.setWall(25_000);
      try {
        env.db.write((tx) => {
          env.stores.seen.acknowledge("local", "s-1", 19_500, tx);
          throw new Error("abort ack");
        });
      } catch {
        // expected
      }
      assertEquals(env.statusStore.list("local").get("/p-paths"), {
        state: "finished",
        since: 19_500,
      });
      env.stores.seen.acknowledge("local", "s-1", 19_500);
      assertEquals(env.statusStore.list("local").get("/p-paths"), {
        state: "none",
        since: 25_000,
      });

      // Path: task create / move / close + rollback
      timer.setWall(30_000);
      env.index.upsert(
        session("s-task", "/p-paths", {
          status: "idle",
          activity: { terminal: 29_000, outcome: "succeeded" },
        }),
      );
      assertEquals(env.statusStore.list("local").get("/p-paths"), {
        state: "finished",
        since: 29_000,
      });
      const task = env.stores.tasks.create("/p-paths", "T1", ["s-task"]);
      const task2 = env.stores.tasks.create("/p-paths", "T2", []);
      env.stores.tasks.reorder("/p-paths", [task2.id, task.id]);
      timer.setWall(32_000);
      try {
        env.db.write((tx) => {
          env.stores.tasks.close(task.id, tx);
          throw new Error("abort close");
        });
      } catch {
        // expected
      }
      assertEquals(env.statusStore.list("local").get("/p-paths"), {
        state: "finished",
        since: 29_000,
      });
      env.stores.tasks.close(task.id);
      assertEquals(
        feature.states.get(entityKey("project", "/p-paths"))?.state,
        "none",
      );
      assertEquals(env.statusStore.list("local").get("/p-paths"), {
        state: "none",
        since: 32_000,
      });

      // Path: session delete and archive inside an open db.write + rollback
      timer.setWall(40_000);
      env.index.upsert(
        session("s-del", "/p-paths", {
          status: "idle",
          activity: { terminal: 39_000, outcome: "succeeded" },
        }),
      );
      assertEquals(env.statusStore.list("local").get("/p-paths"), {
        state: "finished",
        since: 39_000,
      });
      timer.setWall(42_000);
      env.db.write((tx) => {
        env.stores.projects.visit("local", "/p-paths", tx);
        feature.states.session(
          session("s-del", "/p-paths", {
            status: "idle",
            archived: true,
            deleted: { at: 42_000, how: "provider" },
            activity: { terminal: 39_000, outcome: "succeeded" },
          }),
          0,
          39_000,
        );
      });
      assertEquals(env.statusStore.list("local").get("/p-paths"), {
        state: "none",
        since: 42_000,
      });

      // Path: restoreUnseenProjects inside an open db.write
      env.stores.projects.add("local", "/p-restore");
      env.stores.finishes.observe("s-restored", 44_000);
      timer.setWall(45_000);
      env.db.write((tx) => {
        env.stores.projects.visit("local", "/p-restore", tx);
        feature.summaries.restoreFinishes([
          ["s-restored", "/p-restore", 44_000],
        ]);
      });
      assertEquals(env.statusStore.list("local").get("/p-restore"), {
        state: "finished",
        since: 44_000,
      });

      // Path: project inactive on unrelated project inside an open db.write
      env.db.write((tx) => {
        env.stores.projects.inactive("local", "/p-unrelated", true, tx);
      });
    } finally {
      feature.close();
      await env.db.close();
    }

    // Path: migrations at start (upgrade an existing DB without project-status)
    const upgradeDir = await fixture();
    const oldDb = new OtkDb(upgradeDir, [
      projectsMigrations,
      tasksMigrations,
      seenMigrations,
      finishesMigrations,
      projectTemplatesMigrations,
      sessionOwnersMigrations,
    ], { busyms: 5000, backgroundCheckpoint: false });
    oldDb.write((tx) => {
      new Projects(oldDb, () => 1_000).add("local", "/p-migrated", tx);
    });
    await oldDb.close();
    const upgraded = createInboxEnv(upgradeDir, "local", timer.clock);
    const upgradedFeature = upgraded.open();
    try {
      assertEquals(upgraded.statusStore.list("local").size, 0);
    } finally {
      upgradedFeature.close();
      await upgraded.db.close();
    }
  }
});

test("B3 #2: live status changes use event time only if later than the previous state's known time, else now", async () => {
  assertEquals(
    liveTransitionTime("working", 20_000, { runStartedAt: 10_000 }, 30_000),
    30_000,
  );
  assertEquals(
    liveTransitionTime("working", 10_000, { runStartedAt: 25_000 }, 30_000),
    25_000,
  );
  assertEquals(
    liveTransitionTime("finished", 30_000, { latestFinish: 15_000 }, 40_000),
    40_000,
  );
  assertEquals(
    liveTransitionTime("finished", 15_000, { latestFinish: 35_000 }, 40_000),
    35_000,
  );

  const dir = await fixture();
  const timer = makeClock(10_000);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/p-live");
  const feature = env.open();
  try {
    // 1. Run starts at 10_000 -> working since 10_000.
    env.index.upsert(
      session("s-run", "/p-live", {
        status: "busy",
        activity: {
          work: {
            keys: ["run-1"],
            fresh: true,
            items: [{
              id: "run-1",
              kind: "execution",
              label: "Run",
              title: "r1",
              startedAt: 10_000,
            }],
          },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-live"))?.stateSince,
      10_000,
    );

    // 2. Question arrives at 20_000 -> blocked since 20_000.
    timer.setWall(20_000);
    env.index.upsert(
      session("s-run", "/p-live", {
        status: "busy",
        activity: {
          work: {
            keys: ["run-1"],
            fresh: true,
            items: [{
              id: "run-1",
              kind: "execution",
              label: "Run",
              title: "r1",
              startedAt: 10_000,
            }],
          },
          inputs: { keys: ["q-1"], fresh: true },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-live"))?.state,
      "blocked",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-live"))?.stateSince,
      20_000,
    );

    // 3. Unblocked at 30_000 with same run (startedAt 10_000 < 20_000) -> working since 30_000 (now)!
    timer.setWall(30_000);
    env.index.upsert(
      session("s-run", "/p-live", {
        status: "busy",
        activity: {
          work: {
            keys: ["run-1"],
            fresh: true,
            items: [{
              id: "run-1",
              kind: "execution",
              label: "Run",
              title: "r1",
              startedAt: 10_000,
            }],
          },
          inputs: { keys: [], fresh: true },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-live"))?.state,
      "working",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-live"))?.stateSince,
      30_000,
    );

    // 4. Older unseen finish (from 15_000) arriving while working (since 30_000)
    // transitions working -> finished at 35_000 (now, NOT 15_000)!
    timer.setWall(35_000);
    env.index.upsert(
      session("s-old-fin", "/p-live", {
        status: "idle",
        activity: { terminal: 15_000, outcome: "succeeded" },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-live"))?.state,
      "finished",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-live"))?.stateSince,
      35_000,
    );

    // 5. Blocker arrives at 40_000 (blocked since 40_000), then clears at 50_000
    // exposing the older unseen finish (15_000 < 40_000) -> finished since 50_000 (now)!
    timer.setWall(40_000);
    env.index.upsert(
      session("s-run", "/p-live", {
        status: "busy",
        activity: {
          work: { keys: ["run-1"], fresh: true },
          inputs: { keys: ["q-2"], fresh: true },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-live"))?.state,
      "blocked",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-live"))?.stateSince,
      40_000,
    );
    timer.setWall(50_000);
    env.index.upsert(
      session("s-run", "/p-live", {
        status: "idle",
        activity: {
          work: { keys: [], fresh: true },
          inputs: { keys: [], fresh: true },
        },
      }),
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-live"))?.state,
      "finished",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-live"))?.stateSince,
      50_000,
    );
    assertEquals(env.statusStore.list("local").get("/p-live"), {
      state: "finished",
      since: 50_000,
    });
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("B3 #3: a pending stored finish is not treated as acknowledged while its owning adapter is stale or unavailable", async () => {
  for (const mode of ["stale", "unavailable"] as const) {
    const dir = await fixture();
    const day1 = 1_000_000;
    const day4 = 4_000_000;
    const timer = makeClock(day4);
    const env = createInboxEnv(dir, "local", timer.clock);
    env.stores.projects.add("local", "/p-pending-fin");
    env.statusStore.set("local", "/p-pending-fin", "finished", day1);
    env.resetWrites();

    const feature = env.open();
    try {
      feature.instanceConnection("other", "connecting");
      env.index.projectSeeds([{
        directory: "/p-pending-fin",
        hasSessions: true,
        sessionCount: 1,
        lastActivity: day1,
        authority: "unknown",
      }], "other");
      if (mode === "stale") {
        feature.instanceConnection("other", "reconnecting");
        env.index.projectAuthority("stale", "other");
      } else {
        feature.instanceConnection("other", "unavailable");
      }
      // Stored row was pending (never observed as finished in this server process).
      // Reading none while "other" is stale/unavailable must keep stored finished at day1 with 0 writes.
      assertEquals(
        feature.states.get(entityKey("project", "/p-pending-fin"))?.stateSince,
        day1,
      );
      assertEquals(env.statusStore.list("local").get("/p-pending-fin"), {
        state: "finished",
        since: day1,
      });
      assertEquals(env.writes(), 0);
    } finally {
      feature.close();
      await env.db.close();
    }
  }
});

test("B4 #1: first start after update ignores settling none so an earlier running session keeps its run start", async () => {
  const dir = await fixture();
  const timer = makeClock(100_000);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/p-first");
  env.resetWrites();

  const feature = env.open();
  try {
    // Adapter starts connecting (settling = true), no stored row yet.
    feature.instanceConnection("host", "connecting");
    // Seed arrives with lastActivity 90_000 while project currently reads none.
    env.index.projectSeeds([{
      directory: "/p-first",
      hasSessions: true,
      sessionCount: 2,
      lastActivity: 90_000,
      authority: "current",
    }], "host");
    // Now the running session arrives (started at 40_000, earlier than lastActivity 90_000).
    env.ownership.claim("s-run", "host");
    env.index.upsert(
      session("s-run", "/p-first", {
        status: "busy",
        activity: {
          work: {
            keys: ["r-first"],
            fresh: true,
            items: [{
              id: "r-first",
              kind: "execution",
              label: "Run",
              title: "rf",
              startedAt: 40_000,
            }],
          },
        },
      }),
    );
    // Startup settles at 100_000 -> must show and store the run's start (40_000), NOT settle time (100_000)!
    feature.unseenRestored("host");
    feature.bootstrapComplete("host");
    assertEquals(
      feature.states.get(entityKey("project", "/p-first"))?.state,
      "working",
    );
    assertEquals(
      feature.states.get(entityKey("project", "/p-first"))?.stateSince,
      40_000,
    );
    assertEquals(env.statusStore.list("local").get("/p-first"), {
      state: "working",
      since: 40_000,
    });
    assertEquals(env.writes(), 1);
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("B4 #2: rolled-back status write marks tracker unstored so the next observation of the same state writes it", async () => {
  const dir = await fixture();
  const timer = makeClock(10_000);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/p-rb-retry");
  const feature = env.open();
  try {
    env.index.upsert(
      session("s-rb", "/p-rb-retry", {
        status: "idle",
        timeUpdated: 0,
      }),
    );
    assertEquals(env.statusStore.list("local").get("/p-rb-retry"), undefined);

    // Status transitions to working (9_000) inside a write that rolls back.
    const busySession = session("s-rb", "/p-rb-retry", {
      status: "busy",
      activity: {
        work: {
          keys: ["r-rb"],
          fresh: true,
          items: [{
            id: "r-rb",
            kind: "execution",
            label: "Run",
            title: "rb",
            startedAt: 9_000,
          }],
        },
      },
    });
    let threw = false;
    try {
      env.db.write((tx) => {
        env.stores.projects.visit("local", "/p-rb-retry", tx);
        feature.states.session(busySession, 0, 0);
        throw new Error("rollback");
      });
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
    assertEquals(env.statusStore.list("local").get("/p-rb-retry"), undefined);

    // Next observation of the SAME state (working) outside a rolled-back write MUST store it!
    timer.setWall(12_000);
    feature.states.session(busySession, 0, 0);
    assertEquals(env.statusStore.list("local").get("/p-rb-retry"), {
      state: "working",
      since: 9_000,
    });

    // Same for a rolled-back finished -> none transition: next observation of none writes it!
    timer.setWall(20_000);
    const finSession = session("s-rb", "/p-rb-retry", {
      status: "idle",
      activity: { terminal: 19_000, outcome: "succeeded" },
    });
    feature.states.session(finSession, 0, 19_000);
    assertEquals(env.statusStore.list("local").get("/p-rb-retry"), {
      state: "finished",
      since: 19_000,
    });
    timer.setWall(25_000);
    try {
      env.db.write((tx) => {
        env.stores.projects.visit("local", "/p-rb-retry", tx);
        feature.states.session(finSession, 19_000, 19_000);
        throw new Error("rollback none");
      });
    } catch {
      // expected
    }
    assertEquals(env.statusStore.list("local").get("/p-rb-retry"), {
      state: "finished",
      since: 19_000,
    });
    timer.setWall(28_000);
    feature.states.session(finSession, 19_000, 19_000);
    assertEquals(env.statusStore.list("local").get("/p-rb-retry"), {
      state: "none",
      since: 25_000,
    });
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("B5 #2 (#5070581367): a stored row matching an early observation stays pending until settling ends", async () => {
  const dir = await fixture();
  const timer = makeClock(200_000);
  const env = createInboxEnv(dir, "local", timer.clock);
  env.stores.projects.add("local", "/p-match-settle");
  env.statusStore.set("local", "/p-match-settle", "finished", 40_000);
  env.resetWrites();

  const feature = env.open();
  try {
    feature.instanceConnection("host", "connecting");
    env.ownership.claim("s-ms", "host");
    // Early observation matches stored finished while still settling.
    env.index.upsert(
      session("s-ms", "/p-match-settle", {
        status: "idle",
        activity: { terminal: 40_000, outcome: "succeeded" },
      }),
    );
    feature.summaries.restoreFinishes([["s-ms", "/p-match-settle", 40_000]]);
    assertEquals(
      feature.states.get(entityKey("project", "/p-match-settle"))?.stateSince,
      40_000,
    );
    // Transient none during startup settling (e.g. before restored finish settles).
    feature.states.session(
      session("s-ms", "/p-match-settle", { status: "idle" }),
      0,
      0,
    );
    assertEquals(env.writes(), 0);
    assertEquals(env.statusStore.list("local").get("/p-match-settle"), {
      state: "finished",
      since: 40_000,
    });
    // Real finished arrives and startup settles: stored 40_000 survives with zero writes.
    feature.states.session(
      session("s-ms", "/p-match-settle", {
        status: "idle",
        activity: { terminal: 40_000, outcome: "succeeded" },
      }),
      0,
      40_000,
    );
    feature.unseenRestored("host");
    feature.bootstrapComplete("host");
    assertEquals(
      feature.states.get(entityKey("project", "/p-match-settle"))?.stateSince,
      40_000,
    );
    assertEquals(env.statusStore.list("local").get("/p-match-settle"), {
      state: "finished",
      since: 40_000,
    });
    assertEquals(env.writes(), 0);
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("B5 #3 (#5070581372): first none with a known time is stored so restart keeps it; without known time it stays unstored", async () => {
  const dir = await fixture();
  const timer = makeClock(100_000);
  {
    const env = createInboxEnv(dir, "local", timer.clock);
    env.stores.projects.add("local", "/p-known");
    env.stores.projects.add("local", "/p-empty");
    const feature = env.open();
    try {
      env.index.projectSeeds([
        {
          directory: "/p-known",
          hasSessions: true,
          sessionCount: 1,
          lastActivity: 70_000,
          authority: "current",
        },
        {
          directory: "/p-empty",
          hasSessions: false,
          sessionCount: 0,
          lastActivity: null,
          authority: "current",
        },
      ], env.index.defaultInstance);
      assertEquals(
        feature.states.get(entityKey("project", "/p-known"))?.stateSince,
        70_000,
      );
      assertEquals(env.statusStore.list("local").get("/p-known"), {
        state: "none",
        since: 70_000,
      });
      assertEquals(
        feature.states.get(entityKey("project", "/p-empty"))?.stateSince,
        undefined,
      );
      assertEquals(env.statusStore.list("local").get("/p-empty"), undefined);
    } finally {
      feature.close();
      await env.db.close();
    }
  }
  // Restart with a later lastActivity on /p-known: stored 70_000 survives!
  timer.setWall(200_000);
  {
    const env = createInboxEnv(dir, "local", timer.clock);
    const feature = env.open();
    try {
      env.index.projectSeeds([
        {
          directory: "/p-known",
          hasSessions: true,
          sessionCount: 1,
          lastActivity: 150_000,
          authority: "current",
        },
      ], env.index.defaultInstance);
      assertEquals(
        feature.states.get(entityKey("project", "/p-known"))?.stateSince,
        70_000,
      );
      assertEquals(env.statusStore.list("local").get("/p-known"), {
        state: "none",
        since: 70_000,
      });
      assertEquals(env.writes(), 0);
    } finally {
      feature.close();
      await env.db.close();
    }
  }
});

test("B5 #4 (#5070581356): a direct status write failing with StorageFailure marks projects unstored so recovery writes on next observation", async () => {
  const dir = await fixture();
  const timer = makeClock(10_000);
  const reported: unknown[] = [];
  const env = createInboxEnv(dir, "local", timer.clock, {
    observerError: (err) => reported.push(err),
  });
  env.stores.projects.add("local", "/p-sf-retry");
  const realSet = env.statusStore.set.bind(env.statusStore);
  let failWrites = true;
  env.statusStore.set = (user, directory, state, since, tx) => {
    if (failWrites) {
      throw new StorageFailure(
        "full",
        "otk.db",
        "write",
        new Error("disk full"),
      );
    }
    return realSet(user, directory, state, since, tx);
  };
  const feature = env.open();
  try {
    const busySession = session("s-sf", "/p-sf-retry", {
      status: "busy",
      activity: {
        work: {
          keys: ["r-sf"],
          fresh: true,
          items: [{
            id: "r-sf",
            kind: "execution",
            label: "Run",
            title: "sf",
            startedAt: 9_000,
          }],
        },
      },
    });
    env.index.upsert(busySession);
    assertEquals(
      feature.states.get(entityKey("project", "/p-sf-retry"))?.stateSince,
      9_000,
    );
    assert(reported.length >= 1);
    assert(reported.every((err) => err instanceof StorageFailure));
    assertEquals(env.statusStore.list("local").get("/p-sf-retry"), undefined);

    // Storage recovers; next observation of the SAME state persists the row.
    failWrites = false;
    timer.setWall(12_000);
    feature.states.session(busySession, 0, 0);
    assertEquals(env.statusStore.list("local").get("/p-sf-retry"), {
      state: "working",
      since: 9_000,
    });
  } finally {
    feature.close();
    await env.db.close();
  }
});

test("B5 #5: all observation orders up to length 4 preserve every status-time invariant", () => {
  const STATES: readonly ProjectStatus[] = [
    "none",
    "working",
    "blocked",
    "finished",
    "dependencies",
  ];
  const MODES: readonly { settling: boolean; stale: boolean; tag: string }[] = [
    { settling: true, stale: false, tag: "settle" },
    { settling: true, stale: true, tag: "settle+stale" },
    { settling: false, stale: false, tag: "live" },
    { settling: false, stale: true, tag: "stale" },
  ];
  const T_STORED = 50_000;
  const STARTS: readonly {
    name: string;
    tracker?: ProjectStateTracker;
    dbRow?: StoredProjectState;
  }[] = [
    { name: "no-row", tracker: undefined, dbRow: undefined },
    ...STATES.map((state) => ({
      name: `stored:${state}`,
      tracker: { stored: { state, since: T_STORED }, pending: true },
      dbRow: { state, since: T_STORED },
    })),
    ...STATES.map((state) => ({
      name: `rollback:${state}`,
      tracker: {
        pending: false,
        knownState: state,
        knownSince: T_STORED,
        unstored: true,
      },
      dbRow: undefined,
    })),
  ];

  const PROFILES: readonly {
    name: string;
    maxDepth: number;
    events: ProjectStateEvents;
    hasEventTimes: boolean;
    hasFutureEvents: boolean;
  }[] = [
    {
      name: "events-between",
      maxDepth: 4,
      events: {
        runStartedAt: 60_000,
        latestFinish: 70_000,
        knownFinish: 70_000,
        lastActivity: 80_000,
      },
      hasEventTimes: true,
      hasFutureEvents: false,
    },
    {
      name: "events-empty",
      maxDepth: 3,
      events: {},
      hasEventTimes: false,
      hasFutureEvents: false,
    },
    {
      name: "events-older",
      maxDepth: 3,
      events: {
        runStartedAt: 20_000,
        latestFinish: 30_000,
        knownFinish: 30_000,
        lastActivity: 40_000,
      },
      hasEventTimes: true,
      hasFutureEvents: false,
    },
    {
      name: "events-future",
      maxDepth: 3,
      events: {
        runStartedAt: 999_999,
        latestFinish: 999_999,
        knownFinish: 999_999,
        lastActivity: 999_999,
      },
      hasEventTimes: true,
      hasFutureEvents: true,
    },
  ];

  const violations = new Map<string, string>();
  const record = (kind: string, detail: string) => {
    if (!violations.has(kind)) violations.set(kind, detail);
  };

  for (const profile of PROFILES) {
    const walk = (
      startName: string,
      depth: number,
      tracker: ProjectStateTracker | undefined,
      dbRow: StoredProjectState | undefined,
      lastSettledState: ProjectStatus | undefined,
      lastSettledSince: number | undefined,
      awaitingRetry: boolean,
      trace: string[],
    ) => {
      if (depth >= profile.maxDepth) return;
      const now = 100_000 + depth * 10_000;
      for (const state of STATES) {
        for (const mode of MODES) {
          const decision = decideProjectStateSince({
            state,
            tracker,
            events: profile.events,
            stale: mode.stale,
            settling: mode.settling,
            now,
          });
          const stepLabel = `${state}/${mode.tag}@${now}`;
          const nextTrace = [...trace, stepLabel];
          const seq = `${profile.name} [${startName}] -> ${
            nextTrace.join(" -> ")
          }`;

          // Rule 1: nothing is stored while settling.
          if (mode.settling && decision.persist !== undefined) {
            record(
              `persist-while-settling:${mode.tag}`,
              `${seq} persisted ${JSON.stringify(decision.persist)}`,
            );
          }

          // Rule 4a: no time is in the future.
          if (decision.stateSince !== undefined && decision.stateSince > now) {
            record(
              `future-stateSince:${mode.tag}`,
              `${seq} stateSince=${decision.stateSince} > now=${now}`,
            );
          }
          if (decision.persist && decision.persist.since > now) {
            record(
              `future-persist:${mode.tag}`,
              `${seq} persist.since=${decision.persist.since} > now=${now}`,
            );
          }

          // Rule 4b: none is `now` unless the state changed live (excluding
          // future timestamps clamped to now, and non-event states settling
          // into a different/unrecorded state).
          if (!profile.hasFutureEvents && decision.stateSince === now) {
            const liveChange = !mode.settling &&
              tracker?.knownState !== undefined &&
              state !== tracker.knownState &&
              (!tracker.pending ||
                (mode.stale && state === "none" &&
                  tracker.knownState === "finished") ||
                (mode.stale &&
                  (state === "blocked" ||
                    (state === "dependencies" &&
                      tracker.knownState === "none"))));
            const settledNewNonEventState = !mode.settling &&
              (state === "blocked" ||
                (!mode.stale && state === "dependencies") ||
                (!mode.stale && !profile.hasEventTimes &&
                  (state === "working" || state === "finished"))) &&
              tracker?.stored?.state !== state;
            if (!liveChange && !settledNewNonEventState) {
              record(
                `unexpected-now:${state}/${mode.tag}`,
                `${seq} stateSince=now (${now}) without live state change (prev tracker=${
                  JSON.stringify(tracker)
                })`,
              );
            }
          }

          const nextDbRow = decision.persist ?? dbRow;
          let nextSettledState = lastSettledState;
          let nextSettledSince = lastSettledSince;
          let nextAwaitingRetry = awaitingRetry;

          if (!mode.settling && !mode.stale) {
            // Rule 2: shown state's time never changes while settled state is unchanged.
            if (
              lastSettledState !== undefined && state === lastSettledState &&
              decision.stateSince !== lastSettledSince
            ) {
              record(
                `time-changed-same-settled-state:${state}`,
                `${seq} was ${lastSettledSince}, became ${decision.stateSince}`,
              );
            }

            // Rule 5: after a failed or rolled-back write, the next settled observation stores.
            if (
              awaitingRetry && decision.stateSince !== undefined &&
              decision.persist === undefined
            ) {
              record(
                `missing-retry-persist:${state}`,
                `${seq} awaitingRetry=true stateSince=${decision.stateSince} persist=undefined`,
              );
            }

            // Rule 3: restart after any settled step (new tracker from what was stored,
            // same events) shows the same time as before and does not re-persist.
            const restartedTracker: ProjectStateTracker | undefined = nextDbRow
              ? { stored: nextDbRow, pending: true }
              : undefined;
            const afterRestart = decideProjectStateSince({
              state,
              tracker: restartedTracker,
              events: profile.events,
              stale: false,
              settling: false,
              now: now + 5_000,
            });
            if (afterRestart.stateSince !== decision.stateSince) {
              record(
                `restart-time-mismatch:${state}`,
                `${seq} before=${decision.stateSince} afterRestart=${afterRestart.stateSince} dbRow=${
                  JSON.stringify(nextDbRow)
                }`,
              );
            }
            if (afterRestart.persist !== undefined) {
              record(
                `restart-extra-persist:${state}`,
                `${seq} afterRestart persisted ${
                  JSON.stringify(afterRestart.persist)
                } dbRow=${JSON.stringify(nextDbRow)}`,
              );
            }
            // Also verify restart with a later lastActivity still preserves stored none time.
            if (state === "none" && decision.stateSince !== undefined) {
              const afterLaterActivity = decideProjectStateSince({
                state: "none",
                tracker: restartedTracker,
                events: { ...profile.events, lastActivity: now + 2_000 },
                stale: false,
                settling: false,
                now: now + 5_000,
              });
              if (afterLaterActivity.stateSince !== decision.stateSince) {
                record(
                  `restart-none-shifted-by-activity`,
                  `${seq} before=${decision.stateSince} afterLaterActivity=${afterLaterActivity.stateSince} dbRow=${
                    JSON.stringify(nextDbRow)
                  }`,
                );
              }
            }

            nextSettledState = state;
            nextSettledSince = decision.stateSince;
            if (decision.persist !== undefined) nextAwaitingRetry = false;
            else if (decision.stateSince === undefined) {
              nextAwaitingRetry = false;
            }
          } else if (!mode.settling && mode.stale && decision.persist) {
            // A real live transition while stale updates settled state & clears retry.
            nextSettledState = state;
            nextSettledSince = decision.stateSince;
            nextAwaitingRetry = false;
          }

          walk(
            startName,
            depth + 1,
            decision.tracker,
            nextDbRow,
            nextSettledState,
            nextSettledSince,
            nextAwaitingRetry,
            nextTrace,
          );
        }
      }
    };

    for (const start of STARTS) {
      walk(
        start.name,
        0,
        start.tracker,
        start.dbRow,
        undefined,
        undefined,
        !!start.tracker?.unstored,
        [],
      );
    }
  }

  assertEquals(
    [...violations.entries()],
    [],
    `All-orders violations:\n${
      [...violations.entries()].map(([k, v]) => `- [${k}] ${v}`).join("\n")
    }`,
  );
});
