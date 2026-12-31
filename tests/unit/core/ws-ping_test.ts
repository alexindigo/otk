// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import { PROTOCOL_VERSION, type ServerFrame } from "@otk/protocol";
import { OtkDb, Prefs, prefsMigrations, requestsMigrations } from "@otk/store";
import {
  Connections,
  IndexStore,
  prefsOptions,
  RpcRegistry,
} from "../../../core/mod.ts";
import { requestServices } from "../../support/core-request-services.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

/** Exercise the real hello and transport dispatch without a native provider. */
async function pingConnection() {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("not requested")),
      createSession: () => Promise.reject(new Error("not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const rpc = new RpcRegistry(backend, db);
  const requests = await requestServices(rpc, db);
  let admissions = 0, acquisitions = 0, projectReads = 0;
  const accept = requests.coordinator.accept.bind(requests.coordinator);
  requests.coordinator.accept = (...args) => {
    admissions++;
    return accept(...args);
  };
  let revision = 0;
  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    {
      ...requests,
      server: { build: "test", instance: "test" },
      requested: () => acquisitions++,
      projectOrder: {
        get revision() {
          return revision;
        },
        frame() {
          projectReads++;
          return { t: "projects.order", revision, projects: [] };
        },
        listen: () => () => {},
      },
    },
  );
  const frames: ServerFrame[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send(data: string) {
      frames.push(JSON.parse(data));
    },
    close() {},
  } as unknown as WebSocket;
  connections.accept(socket);
  return {
    frames,
    async receive(frame: unknown) {
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    },
    dirtyProjects() {
      revision++;
    },
    counts: () => ({ admissions, acquisitions, projectReads }),
    async [Symbol.asyncDispose]() {
      connections.close();
      await requests.coordinator.stop();
      await db.close();
    },
  };
}

test("hello negotiates clientPing and ping replies directly without request or project acquisition", async () => {
  await using peer = await pingConnection();
  await peer.receive({
    t: "hello",
    protocol: PROTOCOL_VERSION,
    clientPing: true,
  });
  const welcome = peer.frames.find((frame) => frame.t === "welcome");
  assert(welcome?.t === "welcome");
  assertEquals(welcome.clientPing, true);
  assertEquals(welcome.protocol, PROTOCOL_VERSION);
  const before = peer.counts();
  peer.frames.length = 0;
  // A control reply must bypass even dirty project-frame publication.
  peer.dirtyProjects();
  await peer.receive({ t: "ping", id: 7 });
  assertEquals(peer.frames, [{ t: "pong", id: 7 }]);
  assertEquals(peer.counts(), before);
  peer.frames.length = 0;
  await peer.receive({ t: "pong" });
  assertEquals(peer.frames, []);
  assertEquals(peer.counts(), before);
});

test("legacy hello omits clientPing from welcome", async () => {
  await using peer = await pingConnection();
  await peer.receive({ t: "hello", protocol: PROTOCOL_VERSION });
  const welcome = peer.frames.find((frame) => frame.t === "welcome");
  assert(welcome?.t === "welcome");
  assert(!("clientPing" in welcome));
});

test("clientPing negotiation requires literal true", async () => {
  for (const clientPing of [false, 1, "true"]) {
    await using peer = await pingConnection();
    await peer.receive({ t: "hello", protocol: PROTOCOL_VERSION, clientPing });
    const welcome = peer.frames.find((frame) => frame.t === "welcome");
    assert(welcome?.t === "welcome");
    assert(!("clientPing" in welcome));
  }
});

test("control ping accepts only safe numeric integer IDs after welcome", async () => {
  await using peer = await pingConnection();
  await peer.receive({
    t: "hello",
    protocol: PROTOCOL_VERSION,
    clientPing: true,
  });
  const before = peer.counts();
  for (const id of [undefined, null, "7", 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    peer.frames.length = 0;
    await peer.receive({ t: "ping", id });
    assertEquals(peer.frames, [{ t: "error", code: "frame" }]);
  }
  for (const id of [0, -1, Number.MAX_SAFE_INTEGER]) {
    peer.frames.length = 0;
    await peer.receive({ t: "ping", id });
    assertEquals(peer.frames, [{ t: "pong", id }]);
  }
  assertEquals(peer.counts(), before);
});

test("control ping cannot bypass the hello handshake", async () => {
  await using peer = await pingConnection();
  await peer.receive({ t: "ping", id: 7 });
  assertEquals(peer.frames.map((frame) => frame.t), ["error"]);
  assertEquals(peer.counts().admissions, 0);
});
