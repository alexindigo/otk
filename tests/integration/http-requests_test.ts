// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertObjectMatch } from "@std/assert";
import { fromFileUrl } from "@std/path";
import type { App } from "@pathfinder/pathfinder";
import { HttpRequests } from "@otk/client";
import type { Harness } from "@otk/harness";
import type { RequestEvent, RequestRef } from "@otk/protocol";
import { OtkDb } from "@otk/store";
import {
  AuthState,
  BootstrapRequests,
  HttpRequestAdapter,
  loadServiceConfig,
  readExecution,
  RpcRegistry,
  serve as serveCore,
} from "../../core/mod.ts";
import { serve } from "../support/http.ts";
import { bounded, resources, tempDir, test } from "../support/resources.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "http.proof": { params: { username: string }; result: { ok: true } };
  }
}
test("independent HTTP composition holds cookie headers until result and consumer sees exactly one outcome", async () => {
  const db = new OtkDb(await tempDir("http-requests-"), [], { busyms: 5000 }),
    registry = new RpcRegistry({} as Harness, db);
  const held = Promise.withResolvers<void>();
  let effects = 0;
  registry.register("http.proof", {
    params: (input) => ({ username: String(input.username) }),
    execution: {
      kind: "read",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" }),
    },
    handler: async () => {
      effects++;
      await held.promise;
      return { ok: true as const };
    },
  });
  const adapter = new HttpRequestAdapter({
    registry,
    policy: {
      windowms: 10000,
      retentionms: 10000,
      maxpending: 8,
      inputbytes: 10000,
      resultbytes: 1000,
      resumebatch: 8,
      sweepbatch: 8,
      livenessms: 5,
      stoppingms: 5,
    },
    resultHeaders: () => ({ "Set-Cookie": "proof=accepted; HttpOnly; Path=/" }),
  });
  await adapter.start();
  const observed: { status: number; cookie: string | null; path: string }[] =
    [];
  const server = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const path = new URL(request.url).pathname;
      const body = await request.json();
      const secret = request.headers.get("X-OTK-Receipt") ?? "";
      return path.endsWith("request-events")
        ? adapter.events(body.ref, body.after, secret, "consumer")
        : adapter.admit("http.proof", body.ref, body.input, secret, "consumer");
    },
  );
  const http = new HttpRequests({
    base: new URL(`http://127.0.0.1:${server.addr.port}/api/`),
    fetcher: async (url, options) => {
      const response = await fetch(url, options);
      observed.push({
        status: response.status,
        cookie: response.headers.get("Set-Cookie"),
        path: String(url),
      });
      return response;
    },
  });
  try {
    const operation = http.start<{ ok: true }>("login", {
      username: "consumer",
      password: "fixture-secret",
    });
    // Server execution can precede receipt of the admission response by the client.
    const admissionDeadline = performance.now() + 2000;
    while (
      operation.state.phase !== "queued" &&
      performance.now() < admissionDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assertEquals(operation.state.phase, "queued");
    assertEquals(observed.length, 1);
    assertEquals(observed[0].status, 202);
    assertEquals(observed[0].cookie, null);
    held.resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      assertEquals(
        await Promise.race([
          operation.result,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("HTTP result did not reach its consumer")),
              2000,
            );
          }),
        ]),
        { ok: true },
      );
    } finally {
      clearTimeout(timer);
    }
    assertEquals(effects, 1);
    assertEquals(observed[1].cookie, "proof=accepted; HttpOnly; Path=/");
  } finally {
    held.resolve();
    await http.stop();
    await adapter.stop();
    await server.shutdown();
    await db.close();
  }
});

test("legacy HTTP bootstrap reads settle while their own background admission is full", async () => {
  const statePath = await tempDir("http-bootstrap-saturation-");
  const { config: cfg } = loadServiceConfig({
    defaultsPath: fromFileUrl(
      new URL("../../defaults/otk.toml", import.meta.url),
    ),
    env: {},
  });
  cfg.server.port = 0;
  cfg.auth.type = "none";
  cfg.requests.maxpending = 1;
  const db = new OtkDb(statePath, [], cfg.storage);
  resources().defer("bootstrap store", () => db.close());
  const backend = { core: { kind: "external", version: "1" } } as Harness;
  const auth = new AuthState(cfg);
  const window = { id: crypto.randomUUID(), expiresAt: Date.now() + 60_000 };
  const bootstrap = new BootstrapRequests({
    cfg,
    auth,
    backend,
    store: db,
    window: () => window,
  });
  resources().defer("bootstrap requests", () => bootstrap.stop());
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  // Fill this server's HTTP adapter, not the separate WebSocket coordinator.
  bootstrap.registry.register("http.proof", {
    params: (input) => ({ username: String(input.username) }),
    execution: readExecution(() => ({})),
    handler: async () => {
      entered.resolve();
      await held.promise;
      return { ok: true as const };
    },
  });
  await bootstrap.start();
  const server = await serveCore({ cfg, auth, backend, bootstrap } as App);
  resources().defer("reflected HTTP routes", () => server.shutdown());
  const origin = `http://127.0.0.1:${server.addr.port}`;
  const clientID = crypto.randomUUID();
  const ref = (): RequestRef => ({
    clientID,
    id: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: "bootstrap",
  });
  const secret = "a".repeat(64);
  const background = (key: RequestRef, username: string) =>
    bootstrap.adapter.admit(
      "http.proof",
      key,
      { username },
      secret,
      origin,
    );
  try {
    const occupying = await background(ref(), "occupying");
    assertEquals(occupying.status, 202);
    assertEquals((await occupying.json()).t, "request.accepted");
    await bounded("background HTTP read enters", entered.promise);

    let queuedAccepted = false;
    const queued = background(ref(), "queued").then((response) => {
      queuedAccepted = true;
      return response;
    });
    void queued.catch(() => {});

    for (
      const [route, expected] of [
        ["session", {
          authenticated: true,
          setupRequired: false,
          authType: "none",
        }],
        ["health", { ok: true, harness: { kind: "external", version: "1" } }],
      ] as const
    ) {
      const key = ref();
      const admitted = await fetch(`${origin}/api/${route}`, {
        headers: {
          "X-OTK-Request": JSON.stringify(key),
          "X-OTK-Receipt": secret,
        },
        signal: AbortSignal.timeout(5000),
      });
      const accepted = await admitted.json();
      assertEquals(
        admitted.status,
        202,
        `${route}: ${JSON.stringify(accepted)}`,
      );
      assertObjectMatch(accepted, { t: "request.accepted", ref: key });

      const delivery = await fetch(`${origin}/api/request-events`, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          "X-OTK-Receipt": secret,
        },
        body: JSON.stringify({ ref: key, after: accepted.seq }),
        signal: AbortSignal.timeout(5000),
      });
      const body = await delivery.text();
      assertEquals(delivery.status, 200, `${route}: ${body}`);
      const terminal: RequestEvent = JSON.parse(
        body.trim().split("\n").at(-1)!,
      );
      assert(
        terminal.t === "request.result" && terminal.outcome.ok,
        `${route}: ${body}`,
      );
      assertEquals(terminal.ref, key);
      assertObjectMatch(terminal.outcome.result as Record<string, unknown>, {
        ...expected,
        requests: { window },
      });
    }
    assertEquals(queuedAccepted, false);
    held.resolve();
    const admitted = await bounded("queued HTTP read admits", queued);
    assertEquals(admitted.status, 202);
    assertEquals((await admitted.json()).t, "request.accepted");
  } finally {
    held.resolve();
  }
});

test("a real bootstrap 202 keeps the read alive without a body reader or event subscriber", async () => {
  const { config: cfg } = loadServiceConfig({
    defaultsPath: fromFileUrl(
      new URL("../../defaults/otk.toml", import.meta.url),
    ),
    env: {},
  });
  cfg.server.port = 0;
  cfg.auth.type = "none";
  const db = new OtkDb(await tempDir("http-bootstrap-202-"), [], cfg.storage);
  resources().defer("bootstrap store", () => db.close());
  const backend = { core: { kind: "external", version: "1" } } as Harness;
  const auth = new AuthState(cfg);
  const authenticated = auth.authenticated.bind(auth);
  let reads = 0;
  auth.authenticated = (request) => {
    reads++;
    return authenticated(request);
  };
  const window = { id: crypto.randomUUID(), expiresAt: Date.now() + 60_000 };
  const bootstrap = new BootstrapRequests({
    cfg,
    auth,
    backend,
    store: db,
    window: () => window,
  });
  resources().defer("bootstrap requests", () => bootstrap.stop());
  await bootstrap.start();
  const server = await serveCore({ cfg, auth, backend, bootstrap } as App);
  resources().defer("reflected HTTP routes", () => server.shutdown());
  const origin = `http://127.0.0.1:${server.addr.port}`;
  const ref: RequestRef = {
    id: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: "bootstrap",
  };
  const secret = "a".repeat(64);
  const admitted = await fetch(`${origin}/api/session`, {
    headers: {
      "X-OTK-Request": JSON.stringify(ref),
      "X-OTK-Receipt": secret,
    },
    signal: AbortSignal.timeout(5000),
  });
  try {
    assertEquals(admitted.status, 202);
    await bounded(
      "bootstrap read settles",
      bootstrap.adapter.coordinator.idle(),
    );
    assertEquals(reads, 1);
    assertEquals(admitted.bodyUsed, false);
    const accepted = await admitted.json();
    assertObjectMatch(accepted, { t: "request.accepted", ref });
    const delivery = await fetch(`${origin}/api/request-events`, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "X-OTK-Receipt": secret,
      },
      body: JSON.stringify({ ref, after: accepted.seq }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await delivery.text();
    assertEquals(delivery.status, 200, body);
    const terminal: RequestEvent = JSON.parse(
      body.trim().split("\n").at(-1)!,
    );
    assert(terminal.t === "request.result" && terminal.outcome.ok, body);
    assertEquals(terminal.ref, ref);
    assertObjectMatch(terminal.outcome.result as Record<string, unknown>, {
      authenticated: true,
      setupRequired: false,
      authType: "none",
      requests: { window },
    });
    assertEquals(reads, 1, "event delivery must not start another read");
  } finally {
    if (!admitted.bodyUsed) await admitted.body?.cancel();
  }
});
