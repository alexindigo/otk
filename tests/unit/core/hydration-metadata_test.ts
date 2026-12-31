// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { type Harness, markSessionNotFound } from "@otk/harness";
import {
  encodeTaskCursor,
  type IndexMetadata,
  type ServerFrame,
  type TaskRecord,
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
import {
  ConfigError,
  IndexStore,
  loadServiceConfig,
  RpcRegistry,
} from "../../../core/mod.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { RequestAttention } from "../../../core/features/request-attention.ts";
import { viewLease } from "../../../core/ws/params.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

const defaultsPath = new URL("../../../defaults/otk.toml", import.meta.url)
  .pathname;

function meta(
  id: string,
  directory: string,
  overrides: Partial<IndexMetadata> = {},
): IndexMetadata {
  return {
    id,
    directory,
    projectID: "repo",
    title: id,
    archived: false,
    timeCreated: 10,
    timeUpdated: 20,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...overrides,
  };
}

test("[hydration] config defaults to 10/50 and validates 1..500 whole numbers", () => {
  const base = loadServiceConfig({ defaultsPath, env: {} }).config;
  assertEquals(base.hydration, {
    recentSessionsPerProject: 10,
    tasksPageSize: 50,
  });
  const overridden = loadServiceConfig({
    defaultsPath,
    env: {
      OTK_HYDRATION_RECENTSESSIONSPERPROJECT: "25",
      OTK_HYDRATION_TASKSPAGESIZE: "100",
    },
  }).config;
  assertEquals(overridden.hydration, {
    recentSessionsPerProject: 25,
    tasksPageSize: 100,
  });
  for (const bad of ["0", "-1", "501", "1.5"]) {
    assertThrows(
      () =>
        loadServiceConfig({
          defaultsPath,
          env: { OTK_HYDRATION_RECENTSESSIONSPERPROJECT: bad },
        }),
      ConfigError,
    );
    assertThrows(
      () =>
        loadServiceConfig({
          defaultsPath,
          env: { OTK_HYDRATION_TASKSPAGESIZE: bad },
        }),
      ConfigError,
    );
  }
});

test("Inbox exposes per-directory taskVersion, paged tasks.list, tasks.sessionsList, attention summary, and bounded view keys", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const index = new IndexStore();
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const remoteRows = new Map<string, IndexMetadata>([
    [
      "tstv1-lazy",
      meta("tstv1-lazy", "/p", { title: "Lazy session", archived: true }),
    ],
    ["tstv1-retired", meta("tstv1-retired", "/p")],
  ]);
  const harness = {
    core: {
      getSession: (id: string) => {
        if (id === "tstv1-retired") {
          throw markSessionNotFound(new Error("Retired session"));
        }
        const row = remoteRows.get(id);
        return Promise.resolve(
          row && {
            id: row.id,
            directory: row.directory,
            projectID: row.projectID,
            title: row.title,
            archived: row.archived,
            time: { created: row.timeCreated, updated: row.timeUpdated },
          },
        );
      },
      identities: (ids: readonly string[]) =>
        Promise.resolve(
          ids.flatMap((id) => {
            const row = remoteRows.get(id);
            return row ? [row] : [];
          }),
        ),
    },
    capabilities: {},
  } as unknown as Harness;
  const inbox = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
  );
  const requestAttention = new RequestAttention(index, () => false, {
    transcriptFinish: (id, after) => inbox.transcriptFinish(id, after),
    finishedIDs: () => inbox.retainedTerminals(),
  });
  inbox.attentionSource((watermark) => requestAttention.summary(watermark));
  const rpc = new RpcRegistry(harness, db);
  inbox.register(rpc);
  const summaryFrames: Extract<ServerFrame, { t: "inbox.summaries" }>[] = [];
  const stop = inbox.listen((frame) => {
    if (frame.t === "inbox.summaries") summaryFrames.push(frame);
  });
  try {
    stores.projects.add("local", "/p");
    index.upsertMetadata(meta("tstv1-open", "/p"));
    index.upsertMetadata(meta("tstv1-idle", "/p"));
    index.upsertMetadata(
      meta("tstv1-perm", "/p", {
        attention: {
          permissions: 1,
          questions: 0,
          childPermissions: 0,
          childQuestions: 0,
        },
        activity: { permissions: { keys: ["p1"], fresh: true } },
      }),
    );
    index.upsertMetadata(
      meta("tstv1-done", "/p", {
        activity: { terminal: 500 },
      }),
    );
    index.flush();

    assertEquals(inbox.get().summaries?.["/p"]?.taskVersion, 0);

    // Create 3 tasks and verify taskVersion bumps and publishes via summaries.
    const t1 = stores.tasks.create("/p", "One", ["tstv1-open"]);
    const t2 = stores.tasks.create("/p", "Two", [
      "tstv1-lazy",
      "tstv1-retired",
    ]);
    const t3 = stores.tasks.create("/p", "Three", ["tstv1-closed"]);
    stores.tasks.close(t3.id);
    await new Promise((r) => queueMicrotask(() => r(undefined)));
    assertEquals(inbox.get().summaries?.["/p"]?.taskVersion, 4);
    assert(
      summaryFrames.some((frame) =>
        frame.summaries.some((s) => s.directory === "/p" && s.taskVersion === 4)
      ),
    );

    // tasks.list without paging returns full TaskRecord[] (backwards-compatible).
    const all = await rpc.dispatch("tasks.list", {
      directory: "/p",
    }) as TaskRecord[];
    assertEquals(all.map((t) => t.id), [t1.id, t2.id, t3.id]);

    // tasks.list with limit/cursor pages cleanly and validates params.
    const page1 = await rpc.dispatch("tasks.list", {
      directory: "/p",
      limit: 2,
    }) as TaskRecord[];
    assertEquals(page1.map((t) => t.id), [t1.id, t2.id]);
    const page2 = await rpc.dispatch("tasks.list", {
      directory: "/p",
      cursor: encodeTaskCursor(page1[1]),
      limit: 2,
    }) as TaskRecord[];
    assertEquals(page2.map((t) => t.id), [t3.id]);
    await assertRejects(() =>
      rpc.dispatch("tasks.list", { directory: "/p", limit: 0 })
    );
    await assertRejects(() =>
      rpc.dispatch("tasks.list", { directory: "/p", cursor: "invalid" })
    );

    // tasks.sessionsList hydrates missing member identity and returns SessionStructure[].
    const taskSessions = await rpc.dispatch("tasks.sessionsList", {
      taskID: t2.id,
    });
    assertEquals(taskSessions, [{
      id: "tstv1-lazy",
      directory: "/p",
      title: "Lazy session",
      archived: true,
      hierarchy: index.hierarchy.node("tstv1-lazy"),
      timeCreated: 10,
    }]);
    assertEquals(
      await rpc.dispatch("tasks.sessionsList", { taskID: "missing" }),
      [],
    );

    // attention summary respects view.attentionWatermark without scanning idle sessions.
    const leaseLow = viewLease({
      epoch: 1,
      directory: "/p",
      crumbs: [],
      rows: [],
      attentionWatermark: 400,
    });
    assertEquals(inbox.get(leaseLow, new Set()).attention, [
      { sessionID: "tstv1-done", kinds: ["finished"] },
      { sessionID: "tstv1-perm", kinds: ["permission"] },
    ]);
    const leaseHigh = viewLease({
      epoch: 2,
      directory: "/p",
      crumbs: [],
      rows: [],
      attentionWatermark: 500,
    });
    assertEquals(inbox.get(leaseHigh, new Set()).attention, [
      { sessionID: "tstv1-perm", kinds: ["permission"] },
    ]);
    assertThrows(() =>
      viewLease({ epoch: 1, crumbs: [], rows: [], attentionWatermark: -1 })
    );

    // Bounded keys(): includes open task root + visible attention session,
    // excludes closed task roots and idle unretained catalog entries.
    const keys = inbox.keys(leaseLow);
    assert(keys.includes("tstv1-open"));
    assert(keys.includes("tstv1-done"));
    assert(requestAttention.keys().includes("tstv1-perm"));
    assert(!keys.includes("tstv1-closed"));
    assert(!keys.includes("tstv1-idle"));
  } finally {
    stop();
    requestAttention.close();
    inbox.close();
    await db.close();
  }
});
