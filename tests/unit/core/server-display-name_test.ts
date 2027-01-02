// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
// @deno-types="npm:@types/ws@8.18.1"
import WebSocket from "ws";
import type { Harness } from "@otk/harness";
import { PROTOCOL_VERSION, type ServerFrame } from "@otk/protocol";
import {
  OtkDb,
  Prefs,
  prefsMigrations,
  requestsMigrations,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  Connections,
  IndexStore,
  InstanceRegistry,
  prefsOptions,
  registerPrefs,
  registerSessions,
  RpcRegistry,
  startCore,
} from "../../../core/mod.ts";
import { requestServices } from "../../support/core-request-services.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { ownSocket } from "../../support/ws-client.ts";
import { cfg, fixture } from "./support.ts";

function minimalHarness(directory: string): Harness {
  const session = {
    id: "tstv1-s",
    projectID: "p",
    directory,
    title: "Display name fixture",
    time: { created: 1, updated: 1 },
    archived: false,
  };
  return {
    core: {
      kind: "test",
      version: "1",
      start: (sink) => {
        sink.connection("connected");
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.resolve(session),
      createSession: () => Promise.resolve(session),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
}

async function welcomeFor(
  server: Readonly<{
    build: string;
    instance: string;
    name?: string;
    nameConfigured?: true;
  }>,
) {
  const root = await fixture();
  const db = new OtkDb(root, [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const backend = minimalHarness(root);
  const rpc = new RpcRegistry(backend, db);
  const requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    { ...requests, server },
  );
  const frames: ServerFrame[] = [];
  const socket = {
    readyState: globalThis.WebSocket.OPEN,
    bufferedAmount: 0,
    send(data: string) {
      frames.push(JSON.parse(data));
    },
    close() {},
  } as unknown as globalThis.WebSocket;
  connections.accept(socket);
  try {
    await socket.onmessage!.call(
      socket,
      new MessageEvent("message", {
        data: JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION }),
      }),
    );
    const welcome = frames.find((frame) => frame.t === "welcome");
    assert(welcome?.t === "welcome");
    return welcome;
  } finally {
    connections.close();
    await requests.coordinator.stop();
    await db.close();
  }
}

test("Connections welcome serializes optional server name and nameConfigured cleanly", async () => {
  const omitted = await welcomeFor({ build: "b", instance: "i" });
  assertEquals(omitted.sidecar.name, undefined);
  assertEquals(omitted.sidecar.nameConfigured, undefined);
  assertEquals("name" in omitted.sidecar, false);
  assertEquals("nameConfigured" in omitted.sidecar, false);

  const fallback = await welcomeFor({
    build: "b",
    instance: "i",
    name: "ark",
  });
  assertEquals(fallback.sidecar.name, "ark");
  assertEquals(fallback.sidecar.nameConfigured, undefined);
  assertEquals("nameConfigured" in fallback.sidecar, false);

  const configured = await welcomeFor({
    build: "b",
    instance: "i",
    name: "  Ark Lab  ",
    nameConfigured: true,
  });
  assertEquals(configured.sidecar.name, "Ark Lab");
  assertEquals(configured.sidecar.nameConfigured, true);

  const blank = await welcomeFor({
    build: "b",
    instance: "i",
    name: "   ",
    nameConfigured: true,
  });
  assertEquals(blank.sidecar.name, undefined);
  assertEquals(blank.sidecar.nameConfigured, undefined);
  assertEquals("name" in blank.sidecar, false);
  assertEquals("nameConfigured" in blank.sidecar, false);
});

async function startAndReadWelcome(serverName: string) {
  const root = await fixture();
  const settings = cfg();
  settings.server.port = 0;
  settings.server.name = serverName;
  settings.auth.type = "none";
  settings.state.path = join(root, "state");
  await Deno.writeTextFile(
    join(root, "index.html"),
    "<head></head><p>Display name</p>",
  );
  const harness = minimalHarness(root);
  const db = new OtkDb(settings.state.path, [
    prefsMigrations,
    requestsMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const prefs = new Prefs(db, prefsOptions);
  const rpc = new RpcRegistry(harness, db);
  registerSessions(rpc, harness);
  registerPrefs(rpc, harness, prefs);
  const app = await startCore({
    cfg: settings,
    instances: InstanceRegistry.standalone(harness),
    store: db,
    prefs,
    rpc,
    staticRoot: root,
  });
  const base = `http://127.0.0.1:${app.server.addr.port}`;
  let ws: WebSocket | undefined;
  try {
    const html = await (await fetch(base + "/")).text();
    const frames: ServerFrame[] = [];
    ws = new WebSocket(base.replace(/^http/, "ws") + "/api/ws", {
      headers: { Origin: base },
    });
    ownSocket(ws);
    ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => {
      ws!.once("open", resolve);
      ws!.once("error", reject);
    });
    ws.send(JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION }));
    const deadline = Date.now() + 5000;
    let welcome: Extract<ServerFrame, { t: "welcome" }> | undefined;
    while (Date.now() < deadline && !welcome) {
      const found = frames.find((frame) => frame.t === "welcome");
      if (found?.t === "welcome") welcome = found;
      else await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(welcome, "expected welcome frame");
    return { html, welcome };
  } finally {
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        ws!.once("close", resolve);
        ws!.close();
      });
    }
    await app.stop();
  }
}

test("startCore advertises OS hostname or configured server.name in welcome while keeping bootstrap unchanged", async () => {
  const defaultRun = await startAndReadWelcome("");
  assertEquals(defaultRun.welcome.sidecar.name, Deno.hostname());
  assertEquals(defaultRun.welcome.sidecar.nameConfigured, undefined);
  assertEquals("nameConfigured" in defaultRun.welcome.sidecar, false);
  const defaultBootstrapMatch = defaultRun.html.match(
    /<script type="application\/json" id="otk-bootstrap">([\s\S]*?)<\/script>/,
  );
  assert(defaultBootstrapMatch);
  const defaultBootstrap = JSON.parse(defaultBootstrapMatch[1]) as Record<
    string,
    unknown
  >;
  assertEquals("name" in defaultBootstrap, false);
  assertEquals("nameConfigured" in defaultBootstrap, false);

  const configuredRun = await startAndReadWelcome("Ark Lab");
  assertEquals(configuredRun.welcome.sidecar.name, "Ark Lab");
  assertEquals(configuredRun.welcome.sidecar.nameConfigured, true);
  const configuredBootstrapMatch = configuredRun.html.match(
    /<script type="application\/json" id="otk-bootstrap">([\s\S]*?)<\/script>/,
  );
  assert(configuredBootstrapMatch);
  const configuredBootstrap = JSON.parse(configuredBootstrapMatch[1]) as Record<
    string,
    unknown
  >;
  assertEquals("name" in configuredBootstrap, false);
  assertEquals("nameConfigured" in configuredBootstrap, false);
});
