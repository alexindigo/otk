// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { EntityState, IndexMetadata } from "@otk/protocol";
import {
  buildEntityFrame,
  createInboxViewHydrator,
  hydrateInboxViewMetadata,
  sameSelectionMeta,
  selectedSessionEntity,
  selectedSessionMeta,
  stripSelectionDecoration,
} from "../../../core/features/inbox-view.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";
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
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { fixture } from "../../support/config.ts";
import { test } from "../../support/resources.ts";

const metadata = (id: string, parentID?: string): IndexMetadata => ({
  id,
  parentID,
  projectID: "p",
  directory: "/p",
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

Deno.test("Inbox view metadata acquires only missing keys and demanded ancestry", async () => {
  const indexed = new Map([
    ["warm-row", metadata("warm-row", "warm-parent")],
    ["warm-parent", metadata("warm-parent", "cold-ancestor")],
    ["warm-label", metadata("warm-label", "not-leased")],
  ]);
  const signal = new AbortController().signal;
  const calls: string[][] = [];
  const selections: (string | undefined)[] = [];
  const index = { getMetadata: (id: string) => indexed.get(id) };
  const hydrate = (
    ids: readonly string[],
    received?: AbortSignal,
    selected?: string,
  ) => {
    assertStrictEquals(received, signal);
    calls.push([...ids]);
    selections.push(selected);
    return Promise.resolve();
  };
  await hydrateInboxViewMetadata({
    epoch: 1,
    selected: "cold-selected",
    crumbs: ["cold-crumb"],
    rows: ["warm-row", "cold-row"],
  }, {
    index,
    hydrate,
    keys: ["extra-key", "cold-row"],
    labels: ["warm-label", "cold-label", "cold-label", "cold-row"],
  }, signal);
  assertEquals(calls, [[
    "cold-selected",
    "cold-crumb",
    "extra-key",
    "cold-row",
    "cold-ancestor",
    "cold-label",
  ]]);
  assertEquals(selections, ["cold-selected"]);

  for (const id of calls[0]) indexed.set(id, metadata(id));
  await hydrateInboxViewMetadata(
    {
      epoch: 2,
      selected: "cold-selected",
      crumbs: ["cold-crumb"],
      rows: ["warm-row", "cold-row"],
    },
    { index, hydrate, labels: ["warm-label", "cold-label"] },
    signal,
  );
  assertEquals(calls.length, 1);
});

Deno.test("createInboxViewHydrator cancels superseded epochs and close, swallows aborts, and reports non-abort errors safely", async () => {
  const started: { epoch: number; signal: AbortSignal }[] = [];
  const gates = new Map<number, PromiseWithResolvers<void>>();
  const errors: unknown[] = [];
  const hydrator = createInboxViewHydrator(
    (scope, signal) => {
      started.push({ epoch: scope.epoch, signal });
      const gate = Promise.withResolvers<void>();
      gates.set(scope.epoch, gate);
      return gate.promise;
    },
    (error) => errors.push(error),
  );

  const outer = new AbortController();
  const p1 = hydrator.schedule(
    { epoch: 1, directory: "/a", crumbs: [], rows: [] },
    outer.signal,
  );
  assertEquals(started.length, 1);
  assertEquals(started[0].signal.aborted, false);

  // Scheduling epoch 2 immediately aborts epoch 1's hydration signal.
  const p2 = hydrator.schedule(
    { epoch: 2, directory: "/b", crumbs: [], rows: [] },
    outer.signal,
  );
  assertEquals(started[0].signal.aborted, true);
  assertEquals(started.length, 2);
  assertEquals(started[1].signal.aborted, false);

  // Rejecting an aborted epoch is swallowed (never reported to onError).
  gates.get(1)!.reject(new DOMException("aborted", "AbortError"));
  await p1;
  assertEquals(errors, []);

  // Rejecting an active epoch with a real error reports it safely via onError.
  const boom = new Error("digest unavailable");
  gates.get(2)!.reject(boom);
  await p2;
  assertEquals(errors, [boom]);

  // abort() cancels the active epoch cleanly.
  const p3 = hydrator.schedule(
    { epoch: 3, directory: "/c", crumbs: [], rows: [] },
    outer.signal,
  );
  assertEquals(started[2].signal.aborted, false);
  hydrator.abort();
  assertEquals(started[2].signal.aborted, true);
  gates.get(3)!.reject(new Error("late failure after abort"));
  await p3;
  assertEquals(errors, [boom]);
});

Deno.test("selectedSessionEntity attaches composerLink and owning taskKey when assigned", () => {
  const base: EntityState = {
    kind: "session",
    id: "ses-1",
    state: "none",
    previous: "none",
    counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
  };
  const assigned = selectedSessionEntity({
    composerLink: () => "running",
    taskOf: () => "task/main-task",
  }, base);
  assertEquals(assigned.composerLink, "running");
  assertEquals(assigned.taskKey, "task:task/main-task");

  const unassigned = selectedSessionEntity({
    composerLink: () => "none",
    taskOf: () => undefined,
  }, base);
  assertEquals(unassigned.composerLink, "none");
  assertEquals("taskKey" in unassigned, false);
});

Deno.test("2.468a: selectedSessionMeta, sameSelectionMeta, stripSelectionDecoration, and buildEntityFrame own selection metadata cleanly", () => {
  const base: EntityState = {
    kind: "session",
    id: "ses-1",
    state: "working",
    previous: "none",
    counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
  };
  const states = {
    get: (key: string) => (key === "session:ses-1" ? base : undefined),
    composerLink: () => "running" as const,
    taskOf: (id: string) => (id === "ses-1" ? "task/t1" : undefined),
  };

  const none = selectedSessionMeta(states, { epoch: 1 });
  assertEquals(none, { epoch: 1, sessionID: null });

  const missing = selectedSessionMeta(states, { epoch: 2, selected: "ses-x" });
  assertEquals(missing, { epoch: 2, sessionID: "ses-x" });

  const present = selectedSessionMeta(states, { epoch: 3, selected: "ses-1" });
  const expectedPresent = {
    epoch: 3,
    sessionID: "ses-1",
    composerLink: "running" as const,
    taskKey: "task:task/t1",
  };
  assertEquals(present, expectedPresent);

  // sameSelectionMeta compares independent of view epoch.
  assertEquals(sameSelectionMeta(undefined, none), false);
  assertEquals(sameSelectionMeta(none, { epoch: 9, sessionID: null }), true);
  assertEquals(
    sameSelectionMeta(present, { ...expectedPresent, epoch: 9 }),
    true,
  );
  assertEquals(
    sameSelectionMeta(present, { ...expectedPresent, composerLink: "none" }),
    false,
  );
  assertEquals(
    sameSelectionMeta(present, {
      ...expectedPresent,
      taskKey: "task:task/t2",
    }),
    false,
  );

  // stripSelectionDecoration strips composerLink/taskKey from session entities only.
  const project: EntityState = {
    kind: "project",
    id: "/p",
    state: "working",
    previous: "none",
    counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
  };
  const stripped = stripSelectionDecoration({
    "session:ses-1": { ...base, composerLink: "running", taskKey: "task:t1" },
    "project:/p": project,
  });
  assertEquals(stripped["session:ses-1"], base);
  assertStrictEquals(stripped["project:/p"], project);

  // buildEntityFrame omits empty non-baseline frames and builds exact baseline/live frames.
  assertEquals(
    buildEntityFrame({ generation: "g1", entityRevision: 1 }),
    undefined,
  );
  assertEquals(
    buildEntityFrame({
      generation: "g1",
      entityRevision: 1,
      baseline: true,
      selection: none,
    }),
    {
      t: "inbox.entities",
      generation: "g1",
      entityRevision: 1,
      baseline: true,
      selection: none,
    },
  );
  assertEquals(
    buildEntityFrame({
      generation: "g1",
      entityRevision: 2,
      entities: { "session:ses-1": base },
      remove: ["task:task/old"],
      live: true,
      selection: present,
    }),
    {
      t: "inbox.entities",
      generation: "g1",
      entityRevision: 2,
      entities: { "session:ses-1": base },
      remove: ["task:task/old"],
      live: true,
      selection: present,
    },
  );
});

test("2.468a: InboxFeature.get includes an existing selected session even before leased admits it", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  index.upsertMetadata(metadata("s-selected"));
  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  try {
    const snap = feature.get(
      {
        epoch: 1,
        directory: "/p",
        selected: "s-selected",
        crumbs: [],
        rows: [],
      },
      new Set(),
    );
    assertEquals(snap.entities?.["session:s-selected"]?.id, "s-selected");
  } finally {
    feature.close();
    await db.close();
  }
});

test("2.471: openInboxView baseline emits canonical taskDirectory when scoped and null when unscoped", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    projectTemplatesMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    templates: new ProjectTemplates(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
  };
  stores.projects.add("alice", "/p");
  await stores.tasks.create("/p", "Task One", ["s-1"]);
  const index = new IndexStore();
  index.upsertMetadata(metadata("s-1"));
  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  let scope: import("@otk/protocol").ViewLease = {
    epoch: 1,
    crumbs: [],
    rows: [],
  };
  const source = feature.open(() => scope, "conn-1", () => new Set());
  try {
    // 1. Unscoped view emits taskDirectory: null and tasks: [].
    const unscoped = await source.snapshot?.(new AbortController().signal);
    assertEquals(unscoped?.t, "inbox.snapshot");
    if (unscoped?.t === "inbox.snapshot") {
      assertEquals(unscoped.epoch, 1);
      assertEquals(unscoped.taskDirectory, null);
      assertEquals(unscoped.inbox.tasks, []);
    }
    const wireUnscoped: string[] = [];
    await source.inboxSnapshot?.(new AbortController().signal, (segments) => {
      wireUnscoped.push(segments.join(""));
    });
    assertEquals(wireUnscoped.length, 1);
    const parsedUnscoped = JSON.parse(wireUnscoped[0]);
    assertEquals(parsedUnscoped.taskDirectory, null);
    assertEquals(parsedUnscoped.inbox.tasks, []);

    // 2. Scoped view emits canonical leaf taskDirectory and project tasks.
    scope = { epoch: 2, directory: "/p", crumbs: [], rows: [] };
    const scoped = await source.snapshot?.(new AbortController().signal);
    assertEquals(scoped?.t, "inbox.snapshot");
    if (scoped?.t === "inbox.snapshot") {
      assertEquals(scoped.epoch, 2);
      assertEquals(scoped.taskDirectory, "/p");
      assertEquals(scoped.inbox.tasks.map((task) => task.name), ["Task One"]);
    }
    const wireScoped: string[] = [];
    await source.inboxSnapshot?.(new AbortController().signal, (segments) => {
      wireScoped.push(segments.join(""));
    });
    assertEquals(wireScoped.length, 1);
    const parsedScoped = JSON.parse(wireScoped[0]);
    assertEquals(parsedScoped.taskDirectory, "/p");
    assertEquals(
      parsedScoped.inbox.tasks.map((task: { name: string }) => task.name),
      ["Task One"],
    );
  } finally {
    source.close?.();
    feature.close();
    await db.close();
  }
});
