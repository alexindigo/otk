// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { entityKey, type IndexMetadata, type ServerFrame } from "@otk/protocol";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Seen,
  seenMigrations,
  SessionOwners,
  sessionOwnersMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { ProjectSummaries } from "../../../core/index/project-summaries.ts";
import { IndexStore } from "../../../core/index/store.ts";
import {
  isSessionActivityFresh,
  SessionSupervision,
} from "../../../core/index/supervision.ts";
import { fixture } from "../../support/config.ts";
import { ManualClock } from "../../support/manual-clock.ts";
import { test } from "../../support/resources.ts";

function session(
  id = "session",
  authority: IndexMetadata["activityAuthority"] = "current",
  run = "run-1",
): IndexMetadata {
  return {
    id,
    directory: "/project",
    projectID: "project",
    title: id,
    archived: false,
    status: "busy",
    timeCreated: 1,
    timeUpdated: 2,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    activityAuthority: authority,
    activity: { work: { keys: [run], fresh: true } },
  };
}

async function environment() {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const owners = new SessionOwners(db);
  const index = new IndexStore();
  index.bindProjectOwners(new OwnershipMap(owners, () => {}), "host");
  const promoted: string[] = [];
  const inbox = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
    (id) => promoted.push(id),
    undefined,
    undefined,
    undefined,
    undefined,
    new ManualClock(),
  );
  return {
    stores,
    index,
    inbox,
    promoted,
    put(entry: IndexMetadata, instance = "secondary") {
      owners.claim(instance, [entry.id], 1);
      index.upsert(entry);
    },
    async [Symbol.asyncDispose]() {
      inbox.close();
      await db.close();
    },
  };
}

Deno.test("session activity freshness exhaustively separates row authority, availability and legacy staleness", () => {
  const authorities = [undefined, "unknown", "stale", "current"] as const;
  const expected = {
    unknown: [true, false, false, false],
    stale: [false, false, false, false],
    current: [true, true, false, false],
  };
  for (const authority of authorities) {
    let i = 0;
    for (const unavailable of [false, true]) {
      for (const stale of [false, true]) {
        assertEquals(
          isSessionActivityFresh(authority, unavailable, stale),
          expected[authority ?? "unknown"][i++],
          JSON.stringify({ authority, unavailable, stale }),
        );
      }
    }
  }
});

Deno.test("availability and legacy freshness never clear each other's facts", () => {
  const supervision = new SessionSupervision(() => "secondary");
  const current = session();
  const legacy = { ...current, activityAuthority: undefined };
  assertEquals(supervision.available(true, "secondary"), false);
  assertEquals(supervision.available(false, "secondary"), true);
  assertEquals(supervision.available(false, "secondary"), false);
  supervision.freshness(true, "secondary");
  assertEquals(supervision.inputs(current).work, false);
  supervision.freshness(false, "secondary");
  assertEquals(supervision.available(true, "secondary"), true);
  assertEquals(supervision.available(true, "secondary"), false);
  assertEquals(supervision.inputs(current).work, true);
  assertEquals(supervision.inputs(legacy).work, false);
  supervision.freshness(true, "secondary");
  assertEquals(supervision.inputs(legacy).work, true);
  assertEquals(supervision.inputs(session("old", "stale")).work, false);
});

Deno.test("forgetInstance clears both facts only for the evicted instance", () => {
  const supervision = new SessionSupervision((id) => id);
  for (const id of ["removed", "retained"]) {
    supervision.freshness(false, id);
    supervision.available(false, id);
  }
  supervision.forgetInstance("removed");
  supervision.forgetInstance("removed");
  assertEquals(supervision.inputs(session("removed", "unknown")).work, true);
  assertEquals(supervision.available(true, "removed"), false);
  assertEquals(supervision.inputs(session("retained")).work, false);
  supervision.available(true, "retained");
  assertEquals(supervision.inputs(session("retained", "unknown")).work, false);
});

Deno.test("refreshInstance visits session and seed leaves once without scanning unrelated checkouts", () => {
  const supervision = new SessionSupervision(() => "secondary");
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
    undefined,
    supervision,
    undefined,
    () => "secondary",
  );
  const seed = {
    sessionCount: 1,
    lastActivity: 2,
    authority: "current" as const,
  };
  summaries.seed([
    { ...seed, directory: "/project" },
    { ...seed, directory: "/seed-only" },
  ], "secondary");
  summaries.seed([{ ...seed, directory: "/unrelated" }], "host");
  summaries.entry(session("one"));
  summaries.entry(session("two"));
  const checkouts: string[] = [];
  const checkout = summaries.states.checkout.bind(summaries.states);
  summaries.states.checkout = (...args) => {
    checkouts.push(args[0]);
    return checkout(...args);
  };
  supervision.available(false, "secondary");
  summaries.refreshInstance("secondary");
  assertEquals(checkouts, ["/project", "/seed-only"]);
  assertEquals(summaries.values.get("/project")?.status, "none");
  checkouts.length = 0;
  supervision.available(true, "secondary");
  summaries.refreshInstance("secondary");
  assertEquals(checkouts, ["/project", "/seed-only"]);
  assertEquals(summaries.values.get("/project")?.status, "working");
});

for (const resyncBeforeConnected of [true, false]) {
  test(`fresh resync restores wire supervision and observation effects with stale population (before connected: ${resyncBeforeConnected})`, async () => {
    await using env = await environment();
    const { stores, index, inbox, put, promoted } = env;
    inbox.instanceConnection("secondary", "connected");
    index.projectAuthority("current", "secondary");
    put(session("live", "current", "old-run"));
    const task = stores.tasks.create("/project", "Task", ["live"]);
    inbox.instanceConnection("secondary", "reconnecting");
    put(session("live", "stale", "old-run"));
    index.projectAuthority("stale", "secondary");
    stores.tasks.close(task.id);
    stores.projects.inactive("local", "/project", true);
    promoted.length = 0;
    const frames: ServerFrame[] = [];
    const view = inbox.open(
      () => ({
        epoch: 1,
        directory: "/project",
        selected: "live",
        crumbs: [],
        rows: ["live"],
      }),
      "connection",
      () => new Set(["live"]),
    );
    const stop = view.listen((frame) => frames.push(frame));
    try {
      await view.snapshot!();
      if (!resyncBeforeConnected) {
        inbox.instanceConnection("secondary", "connected");
      }
      put(session("live", "current", "new-run"));
      assertEquals(inbox.summaries.isInstanceStale("secondary"), true);
      assertEquals(inbox.summaries.values.get("/project")?.authority, "stale");
      const state = inbox.states.get(entityKey("session", "live"));
      assertEquals(state?.state, "working");
      assertEquals(state?.evidence?.work, true);
      assertEquals(state?.evidence?.nativeRun, true);
      assertEquals(inbox.states.composerLink("live"), "running");
      assertEquals(!!stores.tasks.get(task.id).closed, false);
      assertEquals(promoted, ["live"]);
      assertEquals(stores.projects.list("local")[0].inactive, false);
      await Promise.resolve();
      const wire = frames.filter((frame) => frame.t === "inbox.entities");
      assert(
        wire.some((frame) =>
          frame.entities?.[entityKey("session", "live")]?.state === "working" &&
          frame.entities[entityKey("session", "live")].evidence?.work ===
            true &&
          frame.entities[entityKey("session", "live")].evidence?.nativeRun ===
            true
        ),
      );
      assert(wire.some((frame) =>
        frame.selection?.sessionID === "live" &&
        frame.selection.composerLink === "running"
      ));
      if (resyncBeforeConnected) {
        inbox.instanceConnection("secondary", "connected");
      }
      assertEquals(inbox.states.composerLink("live"), "running");
      assertEquals(inbox.summaries.isInstanceStale("secondary"), true);
    } finally {
      stop();
      view.close?.();
    }
  });
}

test("connected and current population never revive stale session rows", async () => {
  await using env = await environment();
  env.put(session("old", "stale"));
  env.inbox.instanceConnection("secondary", "reconnecting");
  env.index.projectAuthority("stale", "secondary");
  env.inbox.instanceConnection("secondary", "connected");
  env.index.projectAuthority("current", "secondary");
  assertEquals(
    env.inbox.states.get(entityKey("session", "old"))?.state,
    "none",
  );
  assertEquals(env.inbox.states.composerLink("old"), "none");
  env.put(session("old"));
  assertEquals(
    env.inbox.states.get(entityKey("session", "old"))?.state,
    "working",
  );
});

for (const recovery of ["connecting", "connected"] as const) {
  test(`unavailable mutes current rows and refreshes only on availability edges through ${recovery}`, async () => {
    await using env = await environment();
    const { inbox, index, put } = env;
    put(session("one"));
    put(session("two"));
    put({ ...session("other"), directory: "/other" }, "host");
    index.projectAuthority("stale", "secondary");
    const refreshes: string[] = [];
    const refresh = inbox.summaries.refreshInstance.bind(inbox.summaries);
    inbox.summaries.refreshInstance = (instance) => {
      refreshes.push(instance);
      refresh(instance);
    };
    const checkouts: string[] = [];
    const checkout = inbox.states.checkout.bind(inbox.states);
    inbox.states.checkout = (...args) => {
      checkouts.push(args[0]);
      return checkout(...args);
    };
    const packets: string[][] = [];
    let packetCount = 0;
    const packet = inbox.states.publicationPacket.bind(inbox.states);
    inbox.states.publicationPacket = (apply) => {
      packetCount++;
      packet(apply);
    };
    const stop = inbox.observeEntities((upserts) => {
      packets.push(upserts.map(({ id }) => id));
    });
    try {
      inbox.instanceConnection("secondary", "unavailable");
      assertEquals(refreshes, ["secondary"]);
      assertEquals(checkouts, ["/project"]);
      assertEquals(packets.flat(), ["one", "two"]);
      assertEquals(packetCount, 1);
      for (const id of ["one", "two"]) {
        assertEquals(inbox.states.get(entityKey("session", id))?.state, "none");
        assertEquals(inbox.states.composerLink(id), "none");
      }
      assertEquals(
        inbox.states.get(entityKey("session", "other"))?.state,
        "working",
      );
      inbox.instanceConnection("secondary", "unavailable");
      assertEquals(refreshes, ["secondary"]);
      assertEquals(packetCount, 1);
      index.projectAuthority("current", "secondary");
      assertEquals(inbox.states.composerLink("one"), "none");
      index.projectAuthority("stale", "secondary");
      packets.length = 0;
      packetCount = 0;
      checkouts.length = 0;
      inbox.instanceConnection("secondary", recovery);
      assertEquals(refreshes, ["secondary", "secondary"]);
      assertEquals(checkouts, ["/project"]);
      assertEquals(packets.flat(), ["one", "two"]);
      assertEquals(packetCount, 1);
      assertEquals(inbox.states.composerLink("one"), "running");
      assertEquals(inbox.summaries.values.get("/project")?.status, "working");
      assertEquals(inbox.summaries.isInstanceStale("secondary"), true);
      inbox.instanceConnection("secondary", "connected");
      assertEquals(refreshes, ["secondary", "secondary"]);
      assertEquals(packetCount, 1);
    } finally {
      stop();
    }
  });
}

test("connecting startup retains current rows and legacy fallback semantics", async () => {
  await using env = await environment();
  env.inbox.instanceConnection("secondary", "connecting");
  env.put(session("current"));
  env.put({ ...session("legacy"), activityAuthority: undefined });
  assertEquals(env.inbox.states.composerLink("current"), "running");
  assertEquals(env.inbox.states.composerLink("legacy"), "running");
  env.index.projectAuthority("stale", "secondary");
  assertEquals(env.inbox.states.composerLink("current"), "running");
  assertEquals(env.inbox.states.composerLink("legacy"), "none");
  env.inbox.instanceConnection("secondary", "connected");
  assertEquals(env.inbox.states.composerLink("legacy"), "none");
  env.index.projectAuthority("current", "secondary");
  assertEquals(env.inbox.states.composerLink("legacy"), "running");
});

test("index instance eviction forgets supervision facts before an instance ID is reused", async () => {
  await using env = await environment();
  const { inbox, index, put } = env;
  put(session("returning"));
  inbox.instanceConnection("secondary", "unavailable");
  index.projectAuthority("stale", "secondary");
  assertEquals(
    index.evictInstance(
      (id) => index.projectInstance(id) === "secondary",
      "secondary",
    ),
    1,
  );
  assertEquals(inbox.states.get(entityKey("session", "returning")), undefined);
  put({ ...session("returning"), activityAuthority: undefined });
  assertEquals(inbox.states.composerLink("returning"), "running");
  assertEquals(inbox.supervision.available(true, "secondary"), false);
});
