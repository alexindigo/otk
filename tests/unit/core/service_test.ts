// SPDX-License-Identifier: LGPL-3.0-only
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { ownSocket } from "../../support/ws-client.ts";
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
// @deno-types="npm:@types/ws@8.18.1"
import WebSocket from "ws";
import type { Harness } from "@otk/harness";
import {
  OtkDb,
  Prefs,
  prefsMigrations,
  requestsMigrations,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  InstanceRegistry,
  prefsOptions,
  registerPrefs,
  registerSessions,
  RpcRegistry,
  startCore,
} from "../../../core/mod.ts";
import { PROTOCOL_VERSION, type ServerFrame } from "@otk/protocol";
import { cfg, fixture } from "./support.ts";
import { clientRequestPolicy } from "../../../core/config/schema.ts";

test("core service with a composed backend/assets discovers HTTP routes and advertises capabilities to an actual WS consumer", async () => {
  const root = await fixture(), settings = cfg();
  settings.server.port = 0;
  settings.auth.type = "none";
  settings.state.path = join(root, "state");
  await Deno.writeTextFile(
    join(root, "index.html"),
    "<head></head><p>Caller assets</p>",
  );
  await Deno.mkdir(join(root, "assets"));
  await Deno.writeTextFile(join(root, "assets/app.js"), "/* Caller script */");
  const session = {
    id: "tstv1-s",
    projectID: "p",
    directory: root,
    title: "Caller",
    time: { created: 1, updated: 1 },
    archived: false,
  };
  let report: (value: { code: string; message: string }) => void = () => {};
  const startup = Promise.withResolvers<void>();
  const adapterEntered = Promise.withResolvers<void>();
  const harness: Harness = {
    core: {
      kind: "external",
      version: "1",
      start: async (sink) => {
        report = (value) => sink.error?.(value);
        adapterEntered.resolve();
        await startup.promise;
        sink.connection("connected");
      },
      stop: async () => {},
      subscriptions() {},
      getSession: () => Promise.resolve(session),
      identities: (ids) =>
        Promise.resolve(
          ids.map((id) => ({ id, directory: session.directory })),
        ),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
      createSession: () => Promise.resolve(session),
    },
    capabilities: { prompt: undefined },
  };
  const db = new OtkDb(settings.state.path, [
      prefsMigrations,
      requestsMigrations,
      sessionOwnersMigrations,
    ], { busyms: 5000 }),
    prefs = new Prefs(db, prefsOptions),
    rpc = new RpcRegistry(harness, db);
  registerSessions(rpc, harness);
  registerPrefs(rpc, harness, prefs);
  const nativeStates: string[] = [];
  let listening: URL | undefined;
  const starting = startCore({
    cfg: settings,
    instances: InstanceRegistry.standalone(harness),
    store: db,
    prefs,
    rpc,
    staticRoot: root,
    diagnostic: (_level, message) => {
      if (message.startsWith("Listening on ")) {
        listening = new URL(message.slice("Listening on ".length));
      }
    },
    sources: [{
      connection: (state) => nativeStates.push(state),
      listen: () => () => {},
    }],
  });
  let early: string | undefined;
  try {
    await Promise.race([adapterEntered.promise, starting]);
    if (listening) early = await (await fetch(listening)).text();
  } finally {
    startup.resolve();
  }
  const app = await starting;
  const base = `http://127.0.0.1:${app.server.addr.port}`;
  let ws: WebSocket | undefined;
  try {
    assert(
      early?.includes("Caller assets"),
      "routes answer before the adapter commits startup",
    );
    assertEquals(nativeStates, ["connecting", "connected"]);
    const staticPage = await fetch(base + "/");
    assert((await staticPage.text()).includes("Caller assets"));
    const asset = await fetch(base + "/assets/app.js");
    assertEquals(
      asset.headers.get("content-type"),
      "text/javascript; charset=utf-8",
    );
    assertEquals(await asset.text(), "/* Caller script */");
    const spa = await fetch(base + "/projects/demo");
    assertEquals(spa.headers.get("cache-control"), "no-cache");
    assertEquals(
      await spa.text(),
      '<head><base href="../"><script type="application/json" id="otk-bootstrap">' +
        JSON.stringify({
          policy: clientRequestPolicy(settings),
          build: "df3a787fb7808bfb",
        }) +
        "</script></head><p>Caller assets</p>",
    );
    const missingApi = await fetch(base + "/api/missing");
    assertEquals(missingApi.status, 404);
    assertEquals(await missingApi.json(), { code: "not_found" });
    const health = await fetch(base + "/api/health");
    assertEquals((await health.json()).harness, {
      kind: "external",
      version: "1",
    });
    const forbidden = await fetch(base + "/api/logout", { method: "POST" });
    assertEquals(forbidden.status, 403);
    assertEquals((await forbidden.json()).code, "origin");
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
    const wait = async (predicate: (frame: ServerFrame) => boolean) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const found = frames.find(predicate);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("WS frame timeout");
    };
    const welcome = await wait((frame) => frame.t === "welcome");
    assert(welcome.t === "welcome");
    assertEquals(welcome.sidecar.harness.capabilities, []);
    report({ code: "inventory.activity", message: "Safe inventory feedback" });
    assertEquals(await wait((frame) => frame.t === "error"), {
      t: "error",
      code: "inventory.activity",
      message: "Safe inventory feedback",
    });
    const owned = {
      id: crypto.randomUUID(),
      key: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      window: welcome.requests.window.id,
    };
    ws.send(
      JSON.stringify({
        t: "request",
        ref: owned,
        method: "session.get",
        params: { sessionID: "tstv1-s" },
      }),
    );
    const result = await wait((frame) =>
      frame.t === "request.result" && frame.ref.key === owned.key
    );
    assert(result.t === "request.result");
    assert(result.outcome.ok);
    // Q5 adds boundary coverage beside the unchanged coordinated session fields.
    const { load, ...value } = result.outcome
      .result as import("@otk/protocol").RpcResult<"session.get">;
    assertEquals(value, { ...session, owner: "standalone" });
    assertEquals(load.id, owned.key);
    assertEquals(load.state, "complete");
    assertEquals(load.scope, {
      kind: "session-metadata",
      sessionID: session.id,
    });
    const absent = {
      ...owned,
      id: crypto.randomUUID(),
      key: crypto.randomUUID(),
    };
    ws.send(
      JSON.stringify({
        t: "request",
        ref: absent,
        method: "session.prompt",
        params: {},
      }),
    );
    const rejected = await wait((frame) =>
      frame.t === "request.rejected" && frame.ref.key === absent.key
    );
    assert(rejected.t === "request.rejected");
    assertEquals(rejected.error.code, "request.method");
    assert(rejected.error.diagnosticID);
    assertEquals("message" in rejected.error, false);
  } finally {
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        ws!.once("close", resolve);
        ws!.close();
      });
    }
    await app.stop();
  }
});
