// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { deliveredProjectTasks, planNextHydrationStep } from "@otk/client";
import type {
  IndexMetadata,
  ProjectSummary,
  ServerFrame,
  ViewLease,
} from "@otk/protocol";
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
import { InboxFeature } from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";
import {
  admissionClass,
  requestLane,
} from "../../../core/requests/admission.ts";
import { fixture } from "../../support/config.ts";
import { test } from "../../support/resources.ts";

const emptyAttention = {
  permissions: 0,
  questions: 0,
  childPermissions: 0,
  childQuestions: 0,
};

function meta(id: string, directory: string): IndexMetadata {
  return {
    id,
    directory,
    projectID: "repo",
    title: id,
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 10,
    attention: emptyAttention,
  };
}

function projectSummary(
  directory: string,
  overrides: Partial<ProjectSummary> = {},
): ProjectSummary {
  return {
    directory,
    status: "none",
    sessionCount: 5,
    unseenCount: 0,
    lastActivity: 1000,
    authority: "current",
    taskVersion: 1,
    ...overrides,
  };
}

const settleMicrotasks = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

test("2.323: inboxSnapshot publishes local project tasks immediately while hydration is blocked, cancels superseded epochs and close, and streams late session metadata", async () => {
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
  const hydrateCalls: {
    ids: readonly string[];
    signal?: AbortSignal;
    gate: PromiseWithResolvers<void>;
  }[] = [];
  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
    undefined,
    undefined,
    undefined,
    (ids, signal) => {
      const gate = Promise.withResolvers<void>();
      hydrateCalls.push({ ids: [...ids], signal, gate });
      return gate.promise;
    },
  );
  const coldTask = stores.tasks.create("/cold", "Cold Task", ["s-cold"]);
  const nextTask = stores.tasks.create("/next", "Next Task", ["s-next"]);
  let currentView: ViewLease = {
    epoch: 1,
    directory: "/cold",
    selected: "s-cold",
    crumbs: [],
    rows: [],
  };
  const leased = new Set<string>();
  const view = feature.open(() => currentView, "peer-2323", () => leased);
  const frames: ServerFrame[] = [];
  const stopListen = view.listen((frame) => frames.push(frame));
  const socketController = new AbortController();
  const published: ServerFrame[] = [];
  const publish = (wire: readonly string[]) => {
    published.push(JSON.parse(wire.join("")));
  };
  try {
    // 1. Epoch 1 inboxSnapshot must publish local tasks immediately without
    // awaiting blocked session hydration.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      view.inboxSnapshot!(socketController.signal, publish).then(() =>
        "published"
      ),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("blocked-on-hydrate"), 100);
      }),
    ]);
    clearTimeout(timer);
    assertEquals(
      outcome,
      "published",
      "inboxSnapshot must publish immediately while hydrate is still pending",
    );
    assertEquals(hydrateCalls.length, 1);
    assertEquals(hydrateCalls[0].ids, ["s-cold"]);
    assertEquals(hydrateCalls[0].signal?.aborted, false);
    const snap1 = published.find((frame) => frame.t === "inbox.snapshot");
    assert(snap1?.t === "inbox.snapshot");
    assertEquals(snap1.epoch, 1);
    assertEquals(snap1.inbox.tasks.map((t) => t.id), [coldTask.id]);
    assert(
      frames.some((frame) =>
        frame.t === "inbox.selectedEntity" && frame.epoch === 1 &&
        frame.sessionID === "s-cold" && frame.value === null
      ),
      "emitSelected must run immediately on baseline",
    );

    // 2. Switching to epoch 2 cancels epoch 1's superseded hydration immediately
    // and publishes /next tasks immediately.
    currentView = {
      epoch: 2,
      directory: "/next",
      selected: "s-next",
      crumbs: [],
      rows: [],
    };
    published.length = 0;
    frames.length = 0;
    await view.inboxSnapshot!(socketController.signal, publish);
    assertEquals(
      hydrateCalls[0].signal?.aborted,
      true,
      "superseded epoch 1 hydration must be aborted on epoch 2",
    );
    assertEquals(hydrateCalls.length, 2);
    assertEquals(hydrateCalls[1].ids, ["s-next"]);
    assertEquals(hydrateCalls[1].signal?.aborted, false);
    const snap2 = published.find((frame) => frame.t === "inbox.snapshot");
    assert(snap2?.t === "inbox.snapshot");
    assertEquals(snap2.epoch, 2);
    assertEquals(snap2.inbox.tasks.map((t) => t.id), [nextTask.id]);

    // 3. When epoch 2 hydration later populates IndexStore + lease, late
    // session metadata streams via inbox.patch and inbox.selectedEntity.
    frames.length = 0;
    leased.add("s-next");
    index.upsertMetadata(meta("s-next", "/next"));
    view.entriesChanged?.(["s-next"]);
    hydrateCalls[1].gate.resolve();
    await settleMicrotasks();
    assert(
      frames.some((frame) =>
        frame.t === "inbox.selectedEntity" && frame.sessionID === "s-next" &&
        frame.value?.id === "s-next"
      ),
      "late hydrated selected session must emit updated inbox.selectedEntity",
    );
    assert(
      frames.some((frame) =>
        frame.t === "inbox.patch" &&
        frame.ops.some((op) =>
          op.op === "entity.upsert" && op.value.kind === "session" &&
          op.value.id === "s-next"
        )
      ),
      "late hydrated session metadata must stream via inbox.patch",
    );

    // 4. snapshot() also publishes immediately while hydration is pending, and
    // closing the view aborts the active hydration cleanly.
    leased.clear();
    currentView = {
      epoch: 3,
      directory: "/cold",
      selected: "s-cold",
      crumbs: [],
      rows: [],
    };
    let snapTimer: ReturnType<typeof setTimeout> | undefined;
    const snapResult = await Promise.race([
      view.snapshot!(socketController.signal),
      new Promise<"blocked-on-hydrate">((resolve) => {
        snapTimer = setTimeout(() => resolve("blocked-on-hydrate"), 100);
      }),
    ]);
    clearTimeout(snapTimer);
    assert(
      snapResult !== "blocked-on-hydrate" && snapResult.t === "inbox.snapshot",
      "snapshot() must resolve immediately while hydrate is pending",
    );
    assertEquals(snapResult.inbox.tasks.map((t) => t.id), [coldTask.id]);
    assertEquals(hydrateCalls.length, 3);
    assertEquals(hydrateCalls[2].signal?.aborted, false);
    view.close!();
    assertEquals(
      hydrateCalls[2].signal?.aborted,
      true,
      "view.close() must abort active hydration",
    );
  } finally {
    for (const call of hydrateCalls) call.gate.resolve();
    stopListen();
    view.close?.();
    feature.close();
    await db.close();
  }
});

test("2.323: planNextHydrationStep prioritizes lightweight project-tasks ahead of heavy project-sessions", () => {
  const summaries = {
    "/cur": projectSummary("/cur", { taskVersion: 1, lastActivity: 100 }),
    "/hot": projectSummary("/hot", { taskVersion: 2, lastActivity: 500 }),
    "/warm": projectSummary("/warm", { taskVersion: 1, lastActivity: 300 }),
    "/empty": projectSummary("/empty", { taskVersion: 0, lastActivity: 900 }),
  };
  const delivered = new Map(
    deliveredProjectTasks({ summaries, tasks: [], covered: "/cur" }).map((
      entry,
    ) => [entry.directory, entry.taskVersion]),
  );
  const step = planNextHydrationStep({
    currentDirectory: "/cur",
    summaries,
    tasks: [],
    cached: () => undefined,
    settings: { recentSessionsPerProject: 10, tasksPageSize: 50 },
    deliveredTaskVersion: (dir) => delivered.get(dir),
  });
  assertEquals(step, {
    kind: "project-tasks",
    directory: "/hot",
    cursor: undefined,
    limit: 50,
  });
});

test("2.323: tasks.list runs on the foreground interactive read lane", () => {
  const lane = requestLane({ kind: "read" }, { method: "tasks.list" });
  assertEquals(lane, "foreground");
  assertEquals(admissionClass(lane), "interactive");
});
