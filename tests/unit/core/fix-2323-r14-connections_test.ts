// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  PROTOCOL_VERSION,
  type ServerFrame,
  type SessionMetadata,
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
import { InboxFeature } from "../../../core/features/inbox.ts";
import {
  type FrameSource,
  shouldRunInboxSnapshot,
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

test("2.323 R14: same-directory view skips duplicate inbox.snapshot while sending view.ready, inbox.selectedEntity, and non-inbox snapshots", async () => {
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
  stores.tasks.create("/p", "Task P", ["tstv1-a"]);
  stores.tasks.create("/q", "Task Q", ["tstv1-q"]);
  const inboxFeature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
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
      view: {
        epoch: 1,
        directory: "/p",
        selected: "tstv1-a",
        crumbs: [],
        rows: [],
      },
    });
    const inboxCountAfterHello = frames.filter((f) =>
      f.t === "inbox.snapshot"
    ).length;
    assertEquals(inboxCountAfterHello, 1);

    // Same-directory view changing selected/crumbs/rows/historyNeighbors must
    // NOT re-send inbox.snapshot, while still sending view.ready,
    // inbox.selectedEntity, and session.outbox.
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
        f.t === "inbox.selectedEntity" && f.sessionID === "tstv1-b"
      ),
      "same-directory selected change must emit inbox.selectedEntity",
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
    db.close();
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

test("2.323 R14: shouldRunInboxSnapshot requires baseline initially and on directory changes only", () => {
  assertEquals(shouldRunInboxSnapshot(false, undefined, "/p"), true);
  assertEquals(shouldRunInboxSnapshot(false, "/p", "/p"), true);
  assertEquals(shouldRunInboxSnapshot(true, "/p", "/p"), false);
  assertEquals(shouldRunInboxSnapshot(true, "/p", "/q"), true);
  assertEquals(shouldRunInboxSnapshot(true, "/p", undefined), true);
});
