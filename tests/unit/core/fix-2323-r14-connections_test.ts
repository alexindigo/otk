// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  entityKey,
  type EntityState,
  INBOX_PACKET_BYTES,
  isInboxBulk,
  PROTOCOL_VERSION,
  type ServerFrame,
  type SessionMetadata,
  taskEntityID,
} from "@otk/protocol";
import { createInbox, SidecarConnection } from "@otk/client";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Prefs,
  prefsMigrations,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  requestsMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import {
  Connections,
  IndexStore,
  prefsOptions,
  RpcRegistry,
} from "../../../core/mod.ts";
import {
  entityPublishesInSnapshot,
  InboxFeature,
} from "../../../core/features/inbox.ts";
import { buildEntityFrame } from "../../../core/features/inbox-view.ts";
import {
  createConnectionSnapshots,
  type FrameSource,
  mergeSnapshotMode,
  shouldRunInboxSnapshot,
  type SnapshotMode,
} from "../../../core/ws/connections.ts";
import { requestServices } from "../../support/core-request-services.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../support/message-pages.ts";
import {
  bootstrapFetch,
  fixtureRequestPolicy,
  fixtureRequests,
} from "../../support/request-wire.ts";
import { test } from "../../support/resources.ts";
import { waitFor } from "../../support/wait-for.ts";
import { fixture } from "./support.ts";

function sessionMeta(id: string, directory: string): SessionMetadata {
  return {
    id,
    projectID: "p",
    directory,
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
  };
}

test("Inbox snapshot selection preserves non-aggregate leases and startup selects active non-session entities", () => {
  const idle = {
    id: "sample",
    previous: "none",
    state: "none",
    counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
  } as const;
  const active = { ...idle, state: "working" } as const;
  for (const kind of ["checkout", "project", "archive", "program"] as const) {
    assertEquals(
      entityPublishesInSnapshot({ ...idle, kind }, () => false),
      false,
    );
    assertEquals(
      entityPublishesInSnapshot({ ...idle, kind, liveWork: true }, () => false),
      true,
    );
  }
  assertEquals(
    entityPublishesInSnapshot({ ...idle, kind: "global" }, () => false),
    true,
  );
  assertEquals(
    entityPublishesInSnapshot({ ...idle, kind: "session" }, () => false),
    false,
  );
  assertEquals(
    entityPublishesInSnapshot({ ...active, kind: "session" }, () => false),
    true,
  );
  const task: EntityState = { ...active, kind: "task", id: "task/example" };
  assertEquals(entityPublishesInSnapshot(task, () => false), true);
  assertEquals(
    entityPublishesInSnapshot(task, (id) => id === "example"),
    false,
  );
  const lamps: Record<string, EntityState> = {
    "checkout:sample": { ...idle, kind: "checkout", dependencies: 1 },
    "project:sample": { ...active, kind: "project" },
    "program:sample": { ...active, kind: "program" },
    "archive:sample": { ...active, kind: "archive" },
    "global:sample": { ...active, kind: "global" },
    "task:task/example": task,
  };
  const baselineFrame = buildEntityFrame({
    generation: "g",
    entityRevision: 1,
    baseline: true,
    entities: lamps,
  });
  assertEquals(baselineFrame, {
    t: "inbox.entities",
    generation: "g",
    entityRevision: 1,
    baseline: true,
    entities: lamps,
  });
});

test("2.323 R14: same-directory view skips duplicate inbox.snapshot while sending view.ready, inbox.entities selection, and non-inbox snapshots", async () => {
  const db = new OtkDb(await fixture(), [
    prefsMigrations,
    requestsMigrations,
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("Not requested")),
      createSession: () => Promise.reject(new Error("Not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const index = new IndexStore();
  index.upsertMetadata(sessionMeta("tstv1-a", "/p"));
  index.upsertMetadata(sessionMeta("tstv1-b", "/p"));
  index.upsertMetadata(sessionMeta("tstv1-q", "/q"));
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const task = stores.tasks.create("/p", "Task P", ["tstv1-a"]);
  stores.tasks.create("/q", "Task Q", ["tstv1-q"]);
  const inboxFeature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  const states = inboxFeature.states;
  const idle = "/quiet";
  states.checkout(idle, 0);
  states.project(idle, [idle]);
  states.placement({
    directory: idle,
    archived: true,
    availability: "removed",
    topology: { repoID: "quiet", canonicalRoot: idle, leafDirectory: idle },
  });
  states.programs(new Map([["quiet", [idle]]]));
  const session = sessionMeta("tstv1-a", "/p");
  index.upsertMetadata({
    ...session,
    status: "busy",
    activity: { work: { keys: ["run"], fresh: true } },
  });
  states.project("/p", ["/p"]);
  const outboxSnapshots: (string | null)[] = [];
  const outboxSource: FrameSource = {
    listen: () => () => {},
    open: (view) => ({
      listen: () => () => {},
      snapshot: () => {
        const selected = view().selected ?? null;
        outboxSnapshots.push(selected);
        return { t: "session.outbox", sessionID: selected, items: [] };
      },
    }),
  };
  const rpc = new RpcRegistry(backend, db);
  const requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    index,
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    { ...requests, server: { build: "test", instance: "test" } },
    [inboxFeature, outboxSource],
  );
  const frames: ServerFrame[] = [];
  const socket = {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: INBOX_PACKET_BYTES,
    send(value: string) {
      const frame: ServerFrame = JSON.parse(value);
      frames.push(frame);
    },
    close() {
      socket.readyState = WebSocket.CLOSED;
      socket.onclose?.(new CloseEvent("close"));
    },
    onmessage: null as ((event: MessageEvent) => void | Promise<void>) | null,
    onclose: null as ((event: CloseEvent) => void) | null,
  };
  connections.accept(socket as unknown as WebSocket);
  const send = async (frame: unknown) => {
    await socket.onmessage!(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
  };
  try {
    const projectKey = entityKey("project", "/p");
    const taskKey = entityKey("task", taskEntityID("task", task.id));
    await send({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: {
        epoch: 1,
        directory: "/p",
        selected: "tstv1-a",
        crumbs: [],
        rows: [],
      },
    });
    const entitiesFrame = frames.find((f) =>
      f.t === "inbox.entities" && f.baseline
    );
    assert(entitiesFrame?.t === "inbox.entities");
    assertEquals(isInboxBulk(entitiesFrame), false);
    assertEquals(entitiesFrame.entities?.[projectKey]?.state, "working");
    assertEquals(entitiesFrame.entities?.[taskKey]?.state, "working");
    assertEquals(entitiesFrame.entities?.["session:tstv1-a"]?.id, "tstv1-a");
    assertEquals(entitiesFrame.selection?.sessionID, "tstv1-a");
    assertEquals(frames.some((f) => f.t === "inbox.snapshot"), false);
    socket.bufferedAmount = 0;
    const baseline = await waitFor(
      () => frames.find((f) => f.t === "inbox.snapshot"),
      Boolean,
    );
    assert(baseline?.t === "inbox.snapshot");
    assertEquals(entitiesFrame.generation, baseline.generation);
    assertEquals(entitiesFrame.entityRevision, baseline.entityRevision);
    for (
      const key of [
        entityKey("checkout", idle),
        entityKey("project", idle),
        entityKey("archive", "quiet"),
        entityKey("program", "quiet"),
      ]
    ) {
      assertEquals(inboxFeature.get().entities?.[key]?.state, "none", key);
      assertEquals(baseline.inbox.entities?.[key], undefined, key);
    }
    const inboxCountAfterHello = frames.filter((f) =>
      f.t === "inbox.snapshot"
    ).length;
    assertEquals(inboxCountAfterHello, 1);
    const beforeIdle = frames.length;
    index.upsertMetadata(session);
    const latest = await inboxFeature.snapshot();
    assertEquals(latest.inbox.entities?.[projectKey]?.state, "none");
    await waitFor(
      () =>
        frames.slice(beforeIdle).some((f) =>
          f.t === "inbox.entities" && f.live &&
          f.entities?.[projectKey]?.state === "none"
        ),
      Boolean,
    );

    // Same-directory view changing selected/crumbs/rows/historyNeighbors must
    // NOT re-send inbox.snapshot, while still sending view.ready,
    // inbox.entities selection, and session.outbox.
    const mark = frames.length;
    await send({
      t: "view",
      epoch: 2,
      directory: "/p",
      selected: "tstv1-b",
      crumbs: ["tstv1-b"],
      rows: ["tstv1-a", "tstv1-b"],
      historyNeighbors: ["tstv1-a"],
    });
    const sameDirFrames = frames.slice(mark);
    assertEquals(
      sameDirFrames.filter((f) => f.t === "inbox.snapshot").length,
      0,
      "same-directory view must not re-send full inbox.snapshot",
    );
    assert(
      sameDirFrames.some((f) => f.t === "view.ready" && f.epoch === 2),
      "same-directory view must still emit view.ready for epoch 2",
    );
    assert(
      sameDirFrames.some((f) =>
        f.t === "inbox.entities" && f.selection?.sessionID === "tstv1-b"
      ),
      "same-directory selected change must emit inbox.entities selection",
    );
    assert(
      sameDirFrames.some((f) =>
        f.t === "session.outbox" && f.sessionID === "tstv1-b"
      ),
      "same-directory selected change must emit non-inbox session.outbox snapshot",
    );

    // Directory change (/p -> /q) MUST send a fresh inbox.snapshot for /q.
    const dirChangeMark = frames.length;
    await send({
      t: "view",
      epoch: 3,
      directory: "/q",
      selected: "tstv1-q",
      crumbs: [],
      rows: [],
    });
    const dirChangeFrames = frames.slice(dirChangeMark);
    assertEquals(
      dirChangeFrames.filter((f) => f.t === "inbox.snapshot").length,
      1,
      "directory-changing view must send a fresh inbox.snapshot",
    );
    assert(
      dirChangeFrames.some((f) => f.t === "view.ready" && f.epoch === 3),
    );
  } finally {
    connections.close();
    await requests.coordinator.stop();
    inboxFeature.close();
    await db.close();
  }
});

test("2.323 R14: client accepts in-flight inbox.snapshot for current directory after same-directory view bumps viewEpoch", async () => {
  const delivered: ServerFrame[] = [];
  const ws = {
    readyState: WebSocket.OPEN as number,
    send() {},
    close() {
      ws.readyState = WebSocket.CLOSED;
    },
    onopen: () => {},
    onmessage: (_event: { data: string }) => {},
    onclose: () => {},
  };
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame(frame) {
      delivered.push(frame);
      inbox.receive(frame);
    },
  }, {
    policy: fixtureRequestPolicy,
    fetcher: bootstrapFetch(),
    socket: () => ws as unknown as WebSocket,
  });
  let currentDir: string | undefined = "/p";
  const inbox = createInbox(
    { call: () => Promise.resolve(undefined as never) },
    undefined,
    undefined,
    () => connection.viewDirectoryEpoch,
    () => true,
    () => currentDir,
  );
  try {
    await connection.connect();
    ws.onopen();
    ws.onmessage({
      data: JSON.stringify({
        t: "welcome",
        protocol: PROTOCOL_VERSION,
        messages: fixtureMessagePolicy,
        requests: { ...fixtureRequests(), principal: "alice" },
        sidecar: {
          version: "test",
          build: "test",
          instance: "test",
          harness: { kind: "test", version: "test", url: "" },
        },
      }),
    });

    // 1. Directory changes to /p -> viewEpoch 1.
    connection.view({ directory: "/p", crumbs: [], rows: [] });
    const dirEpoch = connection.viewEpoch;

    // 2. Same-directory view updates selected -> viewEpoch 2.
    connection.view({
      directory: "/p",
      selected: "tstv1-a",
      crumbs: [],
      rows: [],
    });
    assertEquals(connection.viewEpoch, dirEpoch + 1);

    // 3. In-flight inbox.snapshot for dirEpoch (directory /p) arrives after
    // same-directory view bumped viewEpoch: must be accepted!
    ws.onmessage({
      data: JSON.stringify({
        t: "inbox.snapshot",
        epoch: dirEpoch,
        generation: "g1",
        revision: 1,
        inbox: {
          projects: [],
          tasks: [{
            id: "t-p",
            directory: "/p",
            name: "Task P",
            order: 0,
            sessions: ["tstv1-a"],
          }],
          seen: {},
          finishes: {},
          pathTemplates: [],
        },
      }),
    });
    assert(
      delivered.some((f) => f.t === "inbox.snapshot" && f.epoch === dirEpoch),
      "connection must deliver in-flight same-directory inbox.snapshot",
    );
    assertEquals(
      inbox.projectTasks("/p")?.map((t) => t.id),
      ["t-p"],
      "inbox must accept in-flight same-directory inbox.snapshot",
    );

    // 4. Switching directory to /q MUST drop any stale /p snapshot.
    currentDir = "/q";
    connection.view({ directory: "/q", crumbs: [], rows: [] });
    const beforeStale = delivered.length;
    ws.onmessage({
      data: JSON.stringify({
        t: "inbox.snapshot",
        epoch: dirEpoch,
        generation: "g1",
        revision: 2,
        inbox: {
          projects: [],
          tasks: [],
          seen: {},
          finishes: {},
          pathTemplates: [],
        },
      }),
    });
    assertEquals(
      delivered.length,
      beforeStale,
      "stale old-directory inbox.snapshot must still be dropped",
    );
  } finally {
    inbox.stop();
    connection.stop();
  }
});

test("2.323 R14: shouldRunInboxSnapshot requires baseline initially, on rebaseline, and on directory changes", () => {
  assertEquals(shouldRunInboxSnapshot(false, undefined, "/p"), true);
  assertEquals(shouldRunInboxSnapshot(false, "/p", "/p"), true);
  assertEquals(shouldRunInboxSnapshot(true, "/p", "/p"), false);
  assertEquals(shouldRunInboxSnapshot(true, "/p", "/p", true), true);
  assertEquals(shouldRunInboxSnapshot(true, "/p", "/q"), true);
  assertEquals(shouldRunInboxSnapshot(true, "/p", undefined), true);
});

test("2.468a: mergeSnapshotMode coalesces modes without dropping inbox or non-inbox work", () => {
  assertEquals(mergeSnapshotMode(undefined, "full"), "full");
  assertEquals(mergeSnapshotMode(undefined, "onlyInbox"), "onlyInbox");
  assertEquals(mergeSnapshotMode(undefined, "skipInbox"), "skipInbox");
  assertEquals(mergeSnapshotMode("onlyInbox", "onlyInbox"), "onlyInbox");
  assertEquals(mergeSnapshotMode("skipInbox", "skipInbox"), "skipInbox");
  assertEquals(mergeSnapshotMode("full", "full"), "full");
  assertEquals(mergeSnapshotMode("onlyInbox", "skipInbox"), "full");
  assertEquals(mergeSnapshotMode("skipInbox", "onlyInbox"), "full");
  assertEquals(mergeSnapshotMode("full", "onlyInbox"), "full");
  assertEquals(mergeSnapshotMode("full", "skipInbox"), "full");
  assertEquals(mergeSnapshotMode("onlyInbox", "full"), "full");
  assertEquals(mergeSnapshotMode("skipInbox", "full"), "full");
});

test("2.468a: createConnectionSnapshots serializes passes, retries superseded rebaseline, and never spins on non-progress", async () => {
  // 1. Overlapping requests coalesce and execute serially; superseded rebaseline retries.
  const executed: SnapshotMode[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let rebaselineNeeded = true;
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let continueFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    continueFirst = resolve;
  });
  const runner = createConnectionSnapshots({
    aborted: () => false,
    needsRebaseline: () => rebaselineNeeded,
    async execute(mode) {
      executed.push(mode);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (executed.length === 1) {
          releaseFirst();
          await firstGate;
          return { superseded: true };
        }
        if (executed.length === 2) {
          // Superseded again while rebaseline is still needed -> must auto-retry onlyInbox.
          return { superseded: true };
        }
        rebaselineNeeded = false;
        return { superseded: false };
      } finally {
        inFlight--;
      }
    },
  });
  const first = runner.run("onlyInbox");
  await firstStarted;
  // Overlapping skipInbox + onlyInbox while pass 1 is active coalesces to "full".
  const second = runner.run("skipInbox");
  const third = runner.run("onlyInbox");
  continueFirst();
  await Promise.all([first, second, third]);
  assertEquals(maxInFlight, 1);
  assertEquals(executed, ["onlyInbox", "full", "onlyInbox"]);

  // 2. skipInbox finishing while needsRebaseline is true retries onlyInbox.
  const skipExecuted: SnapshotMode[] = [];
  let skipRebaseline = true;
  const skipRunner = createConnectionSnapshots({
    aborted: () => false,
    needsRebaseline: () => skipRebaseline,
    execute(mode) {
      skipExecuted.push(mode);
      if (mode === "onlyInbox") skipRebaseline = false;
      return Promise.resolve({ superseded: false });
    },
  });
  await skipRunner.run("skipInbox");
  assertEquals(skipExecuted, ["skipInbox", "onlyInbox"]);

  // 3. Zero-spin guarantee: non-superseded full or onlyInbox pass that leaves
  // needsRebaseline true does NOT spin infinitely.
  const nonProgressExecuted: SnapshotMode[] = [];
  const nonProgressRunner = createConnectionSnapshots({
    aborted: () => false,
    needsRebaseline: () => true,
    execute(mode) {
      nonProgressExecuted.push(mode);
      return Promise.resolve({ superseded: false });
    },
  });
  await nonProgressRunner.run("onlyInbox");
  await nonProgressRunner.run("full");
  assertEquals(nonProgressExecuted, ["onlyInbox", "full"]);
});

test("2.468a: Connections serializes InboxDelivery rebaseline across same-directory view supersession and tracks snapshot() inbox sources", async () => {
  const db = new OtkDb(await fixture(), [
    prefsMigrations,
    requestsMigrations,
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("Not requested")),
      createSession: () => Promise.reject(new Error("Not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const index = new IndexStore();
  let snapshotListener: ((frame: ServerFrame) => void) | undefined;
  let snapshotCalls = 0;
  let pauseSecondSnapshot = false;
  let secondSnapshotStarted!: () => void;
  const secondStarted = new Promise<void>((resolve) => {
    secondSnapshotStarted = resolve;
  });
  let releaseSecondSnapshot!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecondSnapshot = resolve;
  });
  const customInboxSource: FrameSource = {
    listen(listener) {
      snapshotListener = listener;
      return () => {
        snapshotListener = undefined;
      };
    },
    async snapshot() {
      snapshotCalls++;
      if (snapshotCalls === 2 && pauseSecondSnapshot) {
        secondSnapshotStarted();
        await secondGate;
      }
      return {
        t: "inbox.snapshot",
        generation: "g-rebaseline",
        revision: snapshotCalls,
        inbox: {
          projects: [],
          tasks: [],
          seen: {},
          finishes: {},
          pathTemplates: [],
        },
      };
    },
  };
  const rpc = new RpcRegistry(backend, db);
  const requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    index,
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    { ...requests, server: { build: "test", instance: "test" } },
    [customInboxSource],
  );
  const frames: ServerFrame[] = [];
  const socket = {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    send(value: string) {
      frames.push(JSON.parse(value));
    },
    close() {
      socket.readyState = WebSocket.CLOSED;
      socket.onclose?.(new CloseEvent("close"));
    },
    onmessage: null as ((event: MessageEvent) => void | Promise<void>) | null,
    onclose: null as ((event: CloseEvent) => void) | null,
  };
  connections.accept(socket as unknown as WebSocket);
  const send = async (frame: unknown) => {
    await socket.onmessage!(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
  };
  try {
    await send({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: { epoch: 1, directory: "/p", crumbs: [], rows: [] },
    });
    await waitFor(
      () => frames.filter((f) => f.t === "inbox.snapshot").length,
      (n) => n === 1,
    );
    // Block bulk sends so suffix overflows InboxDelivery and triggers rebaseline.
    socket.bufferedAmount = INBOX_PACKET_BYTES;
    pauseSecondSnapshot = true;
    const huge = "x".repeat(4 * INBOX_PACKET_BYTES + 1024);
    snapshotListener!({
      t: "inbox.patch",
      generation: "g-rebaseline",
      from: 1,
      revision: 2,
      ops: [{ op: "templates", values: [huge] }],
    });
    // Drain outbox to trigger InboxDelivery.pull() -> rebaseline().
    socket.bufferedAmount = 0;
    await secondStarted;
    // Same-directory view bumps epoch while rebaseline pass is in flight!
    const viewPromise = send({
      t: "view",
      epoch: 2,
      directory: "/p",
      selected: "tstv1-a",
      crumbs: [],
      rows: [],
    });
    releaseSecondSnapshot();
    await viewPromise;
    await waitFor(
      () =>
        frames.some((f) =>
          f.t === "inbox.snapshot" && f.epoch === 2 && f.revision >= 3
        ),
      Boolean,
    );
    // Confirm InboxDelivery is no longer wedged: subsequent patch delivers cleanly.
    snapshotListener!({
      t: "inbox.patch",
      generation: "g-rebaseline",
      from: 3,
      revision: 4,
      ops: [{ op: "seen", sessionID: "tstv1-a", time: 99 }],
    });
    await waitFor(
      () => frames.some((f) => f.t === "inbox.patch" && f.revision === 4),
      Boolean,
    );
  } finally {
    connections.close();
    await requests.coordinator.stop();
    await db.close();
  }
});
