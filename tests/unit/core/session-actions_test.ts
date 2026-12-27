// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { test } from "../../support/resources.ts";
import { HarnessError } from "@otk/harness";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Requests,
  requestsMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { entityKey, type RequestEvent } from "@otk/protocol";
import {
  IndexStore,
  registerSessionActions,
  RequestCoordinator,
  RpcRegistry,
} from "../../../core/mod.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { resolveForkPlacement } from "../../../core/features/task-create.ts";
import { cfg, fixture } from "./support.ts";
import { stub } from "./rpc_test.ts";

test("session actions are capability-gated and validate before forwarding a trimmed title", async () => {
  const db = new OtkDb(await fixture(), [], { busyms: 5000 });
  const absent = stub(), unavailable = new RpcRegistry(absent, db);
  registerSessionActions(unavailable, absent);
  try {
    assertEquals(
      (await assertRejects(
        () => unavailable.dispatch("session.rename", {}),
        HarnessError,
      )).code,
      "method",
    );
    assertEquals(
      (await assertRejects(
        () => unavailable.dispatch("session.delete", {}),
        HarnessError,
      )).code,
      "method",
    );
    assertEquals(
      (await assertRejects(
        () => unavailable.dispatch("session.fork", {}),
        HarnessError,
      )).code,
      "method",
    );
    const calls: unknown[] = [];
    const harness = stub({
      sessionActions: {
        compact: () => Promise.reject(new Error("Unexpected compact")),
        fork: (id, through) => {
          calls.push(["fork", id, through]);
          return harness.core.getSession(id);
        },
        remove: (id) => {
          calls.push(["delete", id]);
          return Promise.resolve();
        },
        rename: async (id, title) => {
          calls.push([id, title]);
          return { ...(await harness.core.getSession(id)), title };
        },
      },
    });
    const rpc = new RpcRegistry(harness, db);
    const created: string[] = [];
    registerSessionActions(
      rpc,
      harness,
      (directory) => created.push(directory),
    );
    for (
      const params of [{}, { sessionID: "", title: "x" }, {
        sessionID: "tstv1-s",
        title: "  ",
      }, { sessionID: "tstv1-s", title: "x".repeat(201) }]
    ) {
      assertEquals(
        (await assertRejects(
          () => rpc.dispatch("session.rename", params),
          HarnessError,
        )).code,
        params.sessionID === "tstv1-s" ? "session.title" : "params",
      );
    }
    assertEquals(calls, []);
    await rpc.dispatch("session.rename", {
      sessionID: "tstv1-s",
      title: " New ",
    });
    assertEquals(calls, [["tstv1-s", "New"]]);
    assertEquals(
      (await assertRejects(
        () => rpc.dispatch("session.delete", { sessionID: "" }),
        HarnessError,
      )).code,
      "params",
    );
    assertEquals(
      await rpc.dispatch("session.delete", { sessionID: "tstv1-s" }),
      null,
    );
    assertEquals(calls, [["tstv1-s", "New"], ["delete", "tstv1-s"]]);
    for (
      const params of [{}, { sessionID: "" }, {
        sessionID: "tstv1-s",
        through: "",
      }, {
        sessionID: "tstv1-s",
        through: 1,
      }]
    ) {
      assertEquals(
        (await assertRejects(
          () => rpc.dispatch("session.fork", params),
          HarnessError,
        )).code,
        "params",
      );
    }
    const result = await rpc.dispatch("session.fork", {
      sessionID: "tstv1-s",
      through: "last",
    });
    assertEquals(calls.at(-1), ["fork", "tstv1-s", "last"]);
    const expected = await harness.core.getSession("tstv1-s");
    assertEquals(result, expected);
    assertEquals(created, [expected.directory]);
  } finally {
    await db.close();
  }
});

test("compact validates model references and session identity and requires its advertised capability", async () => {
  const db = new OtkDb(await fixture(), [], { busyms: 5000 });
  try {
    const absent = stub(), unavailable = new RpcRegistry(absent, db);
    registerSessionActions(unavailable, absent);
    assertEquals(
      (await assertRejects(
        () => unavailable.dispatch("session.compact", {}),
        HarnessError,
      )).code,
      "method",
    );
    const calls: unknown[] = [];
    const harness = stub({
      sessionActions: {
        rename: () => Promise.reject(new Error("Unexpected rename")),
        remove: () => Promise.reject(new Error("Unexpected removal")),
        fork: () => Promise.reject(new Error("Unexpected fork")),
        compact: (id, model) => {
          calls.push([id, model]);
          return Promise.resolve();
        },
      },
    });
    const rpc = new RpcRegistry(harness, db);
    registerSessionActions(rpc, harness);
    for (
      const params of [
        {},
        { sessionID: "tstv1-s" },
        { sessionID: "", model: { provider: "p", model: "m" } },
        { sessionID: "tstv1-s", model: { provider: "p" } },
        { sessionID: "tstv1-s", model: { provider: "", model: "m" } },
        { sessionID: "tstv1-s", model: { provider: 1, model: "m" } },
      ]
    ) {
      assertEquals(
        (await assertRejects(
          () => rpc.dispatch("session.compact", params),
          HarnessError,
        )).code,
        "params",
      );
    }
    assertEquals(calls, []);
    assertEquals(
      await rpc.dispatch("session.compact", {
        sessionID: "tstv1-s",
        model: { provider: "p", model: "m" },
      }),
      null,
    );
    assertEquals(calls, [["tstv1-s", { provider: "p", model: "m" }]]);
  } finally {
    await db.close();
  }
});

test("session.fork attaches to the source task, marks opened, and emits taskProjection with updated task and opened entity", async () => {
  const db = new OtkDb(
    await fixture(),
    [
      projectsMigrations,
      tasksMigrations,
      seenMigrations,
      finishesMigrations,
      projectTemplatesMigrations,
      requestsMigrations,
    ],
    { busyms: 5000 },
  );
  const index = new IndexStore();
  const sourceSession = {
    id: "tstv1-source",
    title: "PDF digest into topic markdown files",
    directory: "/katana",
    projectID: "katana",
    archived: false,
    time: { created: 1, updated: 1 },
  };
  const forkedSession = {
    id: "tstv1-fork-1",
    title: "PDF digest into topic markdown files (fork #1)",
    directory: "/katana",
    projectID: "katana",
    archived: false,
    time: { created: 2, updated: 2 },
  };
  const metadataOf = (session: typeof sourceSession) => ({
    id: session.id,
    title: session.title,
    directory: session.directory,
    projectID: session.projectID,
    archived: false,
    timeCreated: session.time.created,
    timeUpdated: session.time.updated,
    status: "idle" as const,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  index.upsertMetadata(metadataOf(sourceSession));
  const baseHarness = stub({
    sessionActions: {
      compact: () => Promise.reject(new Error("Unexpected compact")),
      rename: () => Promise.reject(new Error("Unexpected rename")),
      remove: () => Promise.reject(new Error("Unexpected remove")),
      fork: () => {
        index.upsertMetadata(metadataOf(forkedSession));
        return Promise.resolve(forkedSession);
      },
    },
  });
  const harness = {
    ...baseHarness,
    core: {
      ...baseHarness.core,
      getSession: (id: string) =>
        Promise.resolve(
          id === forkedSession.id ? forkedSession : sourceSession,
        ),
      identities: (ids: readonly string[]) =>
        Promise.resolve(
          ids.map((id) => ({
            id,
            directory: sourceSession.directory,
          })),
        ),
    },
  };
  const projects = new Projects(db);
  const tasks = new Tasks(db);
  const seen = new Seen(db);
  const finishes = new Finishes(db);
  const templates = new ProjectTemplates(db);
  const receipts = new Requests(db);
  const inbox = new InboxFeature(
    { projects, tasks, seen, finishes, templates },
    index,
    "local",
    () => Promise.resolve([]),
  );
  const rpc = new RpcRegistry(harness, db);
  inbox.register(rpc);
  registerSessionActions(
    rpc,
    harness,
    undefined,
    inbox.taskCreation.prepareFork,
    undefined,
    inbox.taskCreation.forkTaskProjection,
  );
  const coordinator = new RequestCoordinator({
    registry: rpc,
    receipts,
    policy: cfg().requests,
  });
  try {
    const task = tasks.create("/katana", "main", [sourceSession.id]);
    seen.setOpened("local", sourceSession.id, true);
    await coordinator.start();
    const window = coordinator.window();
    const events: RequestEvent[] = [];
    const recipient = {
      send: (event: RequestEvent) => events.push(event),
      lease: { id: "socket", signal: new AbortController().signal, defer() {} },
    };
    const ref = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: window.id,
    };
    await coordinator.accept(
      "local",
      {
        t: "request",
        ref,
        method: "session.fork",
        params: { sessionID: sourceSession.id },
      },
      recipient,
    );
    await coordinator.idle();
    const result = events.find((e) => e.t === "request.result");
    assert(
      result?.t === "request.result" && result.outcome.ok,
      JSON.stringify(events),
    );
    assertEquals(result.outcome.result, forkedSession);
    assertEquals(tasks.get(task.id).sessions, [
      sourceSession.id,
      forkedSession.id,
    ]);
    assertEquals(
      seen.openedAmong("local", [sourceSession.id, forkedSession.id]).sort(),
      [forkedSession.id, sourceSession.id].sort(),
    );
    const projection = result.outcome.taskProjection;
    assert(projection, "session.fork must emit taskProjection");
    assertEquals(
      projection.inbox.tasks.map(({ id, sessions }) => [id, sessions]),
      [
        [task.id, [sourceSession.id, forkedSession.id]],
      ],
    );
    const forkEntity = projection.inbox.entities.find(
      ({ key }) => key === entityKey("session", forkedSession.id),
    )?.value;
    assertEquals(forkEntity?.kind, "session");
    assertEquals(forkEntity?.opened, true);
  } finally {
    await coordinator.stop();
    inbox.close();
    await db.close();
  }
});

test("resolveForkPlacement keeps forks as siblings of their source (task root vs parent session)", () => {
  assertEquals(
    resolveForkPlacement({
      session: { directory: "/katana" },
      sourceParentID: undefined,
      membership: {
        kind: "assigned",
        rootID: "tstv1-root",
        taskID: "main",
        taskDirectory: "/katana",
      },
      taskDirectory: "/katana",
    }),
    {
      kind: "task-root",
      directory: "/katana",
      taskID: "main",
      reopen: true,
    },
  );
  assertEquals(
    resolveForkPlacement({
      session: { directory: "/katana", parentID: "tstv1-root" },
      sourceParentID: "tstv1-root",
      membership: {
        kind: "assigned",
        rootID: "tstv1-root",
        taskID: "main",
        taskDirectory: "/katana",
      },
      taskDirectory: "/katana",
    }),
    {
      kind: "sibling-session",
      parentID: "tstv1-root",
      directory: "/katana",
      taskID: "main",
      reopen: true,
    },
  );
  assertEquals(
    resolveForkPlacement({
      session: { directory: "/katana", parentID: "tstv1-root" },
      sourceParentID: "tstv1-root",
      membership: {
        kind: "unassigned",
        rootID: "tstv1-root",
      },
    }),
    {
      kind: "sibling-session",
      parentID: "tstv1-root",
      directory: "/katana",
    },
  );
  let mismatchCode = "";
  try {
    resolveForkPlacement({
      session: { directory: "/katana", parentID: "tstv1-other" },
      sourceParentID: "tstv1-root",
      membership: {
        kind: "assigned",
        rootID: "tstv1-root",
        taskID: "main",
        taskDirectory: "/katana",
      },
      taskDirectory: "/katana",
    });
  } catch (error) {
    if (error instanceof HarnessError) mismatchCode = error.code;
  }
  assertEquals(mismatchCode, "params");
});

test("session.fork of a child session stays under the same parent session without promoting it to a task root", async () => {
  const db = new OtkDb(
    await fixture(),
    [
      projectsMigrations,
      tasksMigrations,
      seenMigrations,
      finishesMigrations,
      projectTemplatesMigrations,
      requestsMigrations,
    ],
    { busyms: 5000 },
  );
  const index = new IndexStore();
  const rootSession = {
    id: "tstv1-root",
    title: "Root session",
    directory: "/katana",
    projectID: "katana",
    archived: false,
    time: { created: 1, updated: 1 },
  };
  const childSession = {
    id: "tstv1-child",
    parentID: rootSession.id,
    title: "Child session",
    directory: "/katana",
    projectID: "katana",
    archived: false,
    time: { created: 2, updated: 2 },
  };
  const forkedChild = {
    id: "tstv1-child-fork",
    parentID: rootSession.id,
    title: "Child session (fork #1)",
    directory: "/katana",
    projectID: "katana",
    archived: false,
    time: { created: 3, updated: 3 },
  };
  const metadataOf = (
    session: {
      id: string;
      parentID?: string;
      title: string;
      directory: string;
      projectID: string;
      time: { created: number; updated: number };
    },
  ) => ({
    id: session.id,
    ...(session.parentID ? { parentID: session.parentID } : {}),
    title: session.title,
    directory: session.directory,
    projectID: session.projectID,
    archived: false,
    timeCreated: session.time.created,
    timeUpdated: session.time.updated,
    status: "idle" as const,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  index.upsertMetadata(metadataOf(rootSession));
  index.upsertMetadata(metadataOf(childSession));
  const baseHarness = stub({
    sessionActions: {
      compact: () => Promise.reject(new Error("Unexpected compact")),
      rename: () => Promise.reject(new Error("Unexpected rename")),
      remove: () => Promise.reject(new Error("Unexpected remove")),
      fork: () => {
        index.upsertMetadata(metadataOf(forkedChild));
        return Promise.resolve(forkedChild);
      },
    },
  });
  const harness = {
    ...baseHarness,
    core: {
      ...baseHarness.core,
      getSession: (id: string) =>
        Promise.resolve(
          id === forkedChild.id
            ? forkedChild
            : id === childSession.id
            ? childSession
            : rootSession,
        ),
      identities: (ids: readonly string[]) =>
        Promise.resolve(
          ids.map((id) => ({
            id,
            directory: rootSession.directory,
            ...(id === childSession.id || id === forkedChild.id
              ? { parentID: rootSession.id }
              : {}),
          })),
        ),
    },
  };
  const projects = new Projects(db);
  const tasks = new Tasks(db);
  const seen = new Seen(db);
  const finishes = new Finishes(db);
  const templates = new ProjectTemplates(db);
  const receipts = new Requests(db);
  const inbox = new InboxFeature(
    { projects, tasks, seen, finishes, templates },
    index,
    "local",
    () => Promise.resolve([]),
  );
  const rpc = new RpcRegistry(harness, db);
  inbox.register(rpc);
  registerSessionActions(
    rpc,
    harness,
    undefined,
    inbox.taskCreation.prepareFork,
    undefined,
    inbox.taskCreation.forkTaskProjection,
  );
  const coordinator = new RequestCoordinator({
    registry: rpc,
    receipts,
    policy: cfg().requests,
  });
  try {
    const task = tasks.create("/katana", "main", [rootSession.id]);
    seen.setOpened("local", rootSession.id, true);
    seen.setOpened("local", childSession.id, true);
    await coordinator.start();
    const window = coordinator.window();
    const events: RequestEvent[] = [];
    const recipient = {
      send: (event: RequestEvent) => events.push(event),
      lease: { id: "socket", signal: new AbortController().signal, defer() {} },
    };
    const ref = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: window.id,
    };
    await coordinator.accept(
      "local",
      {
        t: "request",
        ref,
        method: "session.fork",
        params: { sessionID: childSession.id },
      },
      recipient,
    );
    await coordinator.idle();
    const result = events.find((e) => e.t === "request.result");
    assert(
      result?.t === "request.result" && result.outcome.ok,
      JSON.stringify(events),
    );
    assertEquals(result.outcome.result, forkedChild);
    // Child fork must NOT be promoted into task_sessions as a root.
    assertEquals(tasks.get(task.id).sessions, [rootSession.id]);
    assertEquals(tasks.owner(forkedChild.id), undefined);
    assertEquals(
      seen.openedAmong("local", [
        rootSession.id,
        childSession.id,
        forkedChild.id,
      ]).sort(),
      [childSession.id, forkedChild.id, rootSession.id].sort(),
    );
    const projection = result.outcome.taskProjection;
    assert(projection, "child session.fork must emit taskProjection");
    assertEquals(
      projection.inbox.tasks.map(({ id, sessions }) => [id, sessions]),
      [[task.id, [rootSession.id]]],
    );
    const forkEntity = projection.inbox.entities.find(
      ({ key }) => key === entityKey("session", forkedChild.id),
    )?.value;
    assertEquals(forkEntity?.kind, "session");
    assertEquals(forkEntity?.opened, true);
    const forkFamily = projection.index.families.find(
      ({ id }) => id === forkedChild.id,
    );
    assertEquals(forkFamily?.hierarchy.rootID, rootSession.id);
    assertEquals(forkFamily?.hierarchy.membership, {
      kind: "assigned",
      rootID: rootSession.id,
      taskID: task.id,
      taskDirectory: "/katana",
    });
  } finally {
    await coordinator.stop();
    inbox.close();
    await db.close();
  }
});
