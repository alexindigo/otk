// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join, resolve } from "@std/path";
import { FETCH_SLOTS } from "@otk/protocol";
import { OtkDb } from "@otk/store";
import WebSocket from "ws";
import type { RpcRegistry } from "../../core/ws/registry.ts";
import { start } from "../../main.ts";
import { beta2Migrations } from "./beta1-state.ts";
import { cfg } from "./config.ts";
import { FakeLlm } from "./fake-llm.ts";
import { serve } from "./http.ts";
import { nativeKind, nativeVersion } from "./native.ts";
import { resources, tempDir, withResources } from "./resources.ts";
import { createScale, scaleDiscovery } from "./scale-native.ts";
import { seedScaleSeen } from "./scale-seen.ts";
import { SidecarTest } from "./sidecar.ts";
import {
  observeTranscriptCancellations,
  type TranscriptCancellation,
} from "./transcript-cancellation-witness.ts";
import { V2SessionScale } from "./v2-session-scale.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "fixture.scope": {
      params: { scope: string };
      result: { scope: string; rows: { id: string; title: string }[] };
    };
  }
}

/** Run only with the independently verified a4d7cd158 binary as argv[0]. */
await withResources("browser transcript admission", async () => {
  assert(Deno.args[0], "Expected the shipped a4d7cd158 binary");
  const mode = Deno.args[1];
  assert(mode === "legacy" || mode === "mixed");
  const legacyBinary = resolve(Deno.args[0]);
  const root = await tempDir("ta-"), fake = new FakeLlm();
  const native = await createScale(join(root, "fixture"), root, fake);
  await scaleDiscovery(native);
  assert(native.manifest.sessions.length >= 2600);
  const legacy = await (async () => {
    const previous = Deno.env.get("OTK_TEST_BINARY");
    Deno.env.set("OTK_TEST_BINARY", legacyBinary);
    try {
      return await SidecarTest.start({
        kind: nativeKind,
        root: native.root,
        directory: native.directory,
        url: native.url,
        db: native.db,
        ...(native instanceof V2SessionScale
          ? { discoveryEnv: native.native.discoveryEnv }
          : {}),
      });
    } finally {
      if (previous === undefined) Deno.env.delete("OTK_TEST_BINARY");
      else Deno.env.set("OTK_TEST_BINARY", previous);
    }
  })();
  resources().defer("legacy asset donor", () => legacy.stop());

  const config = cfg();
  config.auth.type = "none";
  config.server.port = 0;
  config.state.path = join(root, "state");
  config.harness.url = native.url;
  config.harness.db = native.db;
  config.harness.type = nativeKind;
  config.requests.maxpending = 1;
  // Make the server slots, rather than the browsers' local queues, the bottleneck.
  config.messages.concurrency = 12;
  if (!(native instanceof V2SessionScale)) {
    config.harness.modelcatalogurl = (await native.modelCatalog()).url;
  }
  // Exercise live work over a real existing user's history. This does not
  // remove any native sessions. Only the pinned, already-viewed terminals
  // are acknowledged; fresh work and attention are produced by the fixture.
  const state = new OtkDb(config.state.path, beta2Migrations, config.storage);
  try {
    seedScaleSeen(state, native.db, nativeKind, native.manifest.sessions);
  } finally {
    await state.close();
  }
  const app = await start(config);
  resources().defer("candidate", () => app.stop());
  const base = `http://127.0.0.1:${app.server.addr.port}`;
  const legacyPage = serveLegacyPage(legacy.url, base);
  const rows = native.manifest.sessions.filter((row) =>
    row.directory === native.directory
  );
  assert(rows.length >= 9);
  const [oldSession, nextSession, oldSelect, newSelect, ask, ...pool] = rows
    .slice(1, 9);
  const warm = new Map(pool.map((row) => [row.id, row]));
  assertEquals(warm.size, 3);
  // One bounded page per scope. These are fixture pages, not M's wire shape.
  const scopes = mode === "mixed"
    ? ["projectTasks", "taskSessions", "programsAndProjects"].map((
      scope,
      i,
    ) => ({
      scope,
      rows: [{ id: pool[i].id, title: pool[i].title }],
    }))
    : [];
  const asset = async (origin: string) => {
    const html = await (await fetch(origin + "/")).text();
    const path = /<script[^>]+src="([^"]+)"/.exec(html)?.[1];
    assert(path, `No browser module in ${origin}`);
    const url = new URL(path, origin);
    const response = await fetch(url);
    assert(response.ok);
    const digest = await crypto.subtle.digest(
      "SHA-256",
      await response.arrayBuffer(),
    );
    return {
      path: url.pathname,
      sha256: Array.from(
        new Uint8Array(digest),
        (n) => n.toString(16).padStart(2, "0"),
      ).join(""),
    };
  };
  const [oldAsset, newAsset] = await Promise.all([
    asset(legacyPage),
    asset(base),
  ]);
  assert(
    oldAsset.path !== newAsset.path && oldAsset.sha256 !== newAsset.sha256,
    "The two pages must use different module paths and bytes",
  );
  console.info({
    nativeVersion,
    population: native.manifest.sessions.length,
    oldAsset,
    newAsset,
  });

  const unlock = Promise.withResolvers<void>();
  const unlockScope = Promise.withResolvers<void>();
  const scopeOwner = new AbortController();
  const lease = {
    id: crypto.randomUUID(),
    signal: scopeOwner.signal,
    defer() {},
  };
  const scopeResults: Promise<unknown>[] = [];
  resources().defer("release browser fixture holds", async () => {
    unlock.resolve();
    unlockScope.resolve();
    scopeOwner.abort();
    fake.releaseAll();
    await Promise.allSettled(scopeResults);
  });
  const active = { current: 0, attention: 0, background: 0, legacy: 0 };
  const witness = mode === "mixed"
    ? observeTranscriptCancellations()
    : undefined;
  if (witness) {
    resources().defer("transcript cancellation witness", witness.restore);
  }
  const cancellations: TranscriptCancellation[] = [];
  const counts = {
    active,
    peak: { ...active },
    held: 0,
    completed: 0,
    cancelled: 0,
    ...(witness && { cancellations }),
    started: [] as { id: string; foreground: boolean }[],
    scopes: {
      requested: [] as string[],
      started: [] as string[],
      settled: [] as typeof scopes,
      failed: [] as string[],
    },
  };
  const enter = (lane: keyof typeof active) => {
    counts.peak[lane] = Math.max(counts.peak[lane], ++active[lane]);
    return () => active[lane]--;
  };
  const acquire = app.backend.core.listMessages.bind(app.backend.core);
  app.backend.core.listMessages = async (id, opts, signal) => {
    counts.started.push({ id, foreground: !!opts.foreground });
    // The fixture has one human ask, and neither page selects it. Seeded
    // historical finishes are already seen, so other foreground is selected.
    const leave = enter(
      !opts.foreground ? "legacy" : id === ask.id ? "attention" : "current",
    );
    try {
      if (!opts.foreground && warm.has(id)) {
        counts.held++;
        try {
          await waitForRelease(unlock.promise, signal);
        } finally {
          counts.held--;
        }
      }
      const page = await acquire(id, opts, signal);
      counts.completed++;
      return page;
    } catch (error) {
      if (signal?.aborted) {
        counts.cancelled++;
        if (witness) {
          cancellations.push(witness.record(id, !!opts.foreground, signal));
        }
      }
      throw error;
    } finally {
      leave();
    }
  };
  const scopePages = new Map(scopes.map((page) => [page.scope, page]));
  const registry: RpcRegistry = app.requests.options.registry;
  registry.register("fixture.scope", {
    params: (raw) => ({ scope: String(raw.scope) }),
    execution: {
      kind: "read",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" as const }),
    },
    handler: async (ctx, { scope }) => {
      const page = scopePages.get(scope);
      assert(page, `Unknown fixture scope ${scope}`);
      counts.scopes.started.push(page.scope);
      const leave = enter("background");
      try {
        await waitForRelease(unlockScope.promise, ctx.execution?.signal);
        return page;
      } finally {
        leave();
      }
    },
  });
  function requestScopes() {
    assertEquals(mode, "mixed");
    assertEquals(counts.scopes.requested, []);
    const clientID = crypto.randomUUID();
    const window = app.requests.window().id;
    for (const page of scopes) {
      counts.scopes.requested.push(page.scope);
      const done = Promise.withResolvers<void>();
      const ref = {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID,
        window,
      };
      const submitted = app.requests.accept("local", {
        t: "request",
        ref,
        method: "fixture.scope",
        params: { scope: page.scope },
      }, {
        lease,
        send(event) {
          if (event.t === "request.result") {
            if (event.outcome.ok) {
              counts.scopes.settled.push(
                event.outcome.result as (typeof scopes)[number],
              );
            } else {
              counts.scopes.failed.push(JSON.stringify(event.outcome.error));
            }
            done.resolve();
          } else if (event.t === "request.rejected") {
            counts.scopes.failed.push(JSON.stringify(event.error));
            done.resolve();
          }
        },
      }).then(() => done.promise, (error) => {
        counts.scopes.failed.push(String(error));
      });
      scopeResults.push(submitted);
    }
  }
  const probe = serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    async (request) => {
      const { pathname, searchParams } = new URL(request.url);
      if (request.method === "POST") {
        if (pathname === "/release") {
          unlock.resolve();
          unlockScope.resolve();
          fake.releaseAll();
        } else if (pathname === "/scopes") {
          requestScopes();
        } else if (pathname === "/release-scopes") {
          unlockScope.resolve();
        } else if (pathname === "/warm") {
          const row = warm.get(searchParams.get("id") ?? "");
          assert(row);
          const text = `Keep ${row.nativeID} working`;
          fake.queueHeldStart({ forPrompt: text, chunks: ["Warmed."] });
          await startPrompt(native, row, text);
        } else if (pathname === "/ask") {
          if (native instanceof V2SessionScale) {
            await native.native.api.session.form.create({
              sessionID: ask.nativeID,
              title: "Choose now",
              metadata: { kind: "question" },
              fields: [{
                key: "answer",
                type: "string",
                options: [{ label: "Yes", value: "yes" }],
              }],
            });
          } else {
            const text = "Ask a browser admission question";
            fake.queue({
              forPrompt: text,
              tool: {
                name: "question",
                input: {
                  questions: [{
                    header: "Choose now",
                    question: "Proceed?",
                    options: [{ label: "Yes", description: "Proceed" }],
                    multiple: false,
                  }],
                },
              },
            });
            await startPrompt(native, ask, text);
          }
        } else return new Response(null, { status: 404 });
      }
      return Response.json(counts);
    },
  );

  // The old binary only supplies the HTML/assets to its page. Both pages use
  // exactly the candidate's HTTP APIs and real WebSocket (no fabricated RPCs).
  const fixture = {
    mode,
    base,
    legacyPage,
    oldAsset: oldAsset.path,
    newAsset: newAsset.path,
    oldSession: oldSession.id,
    nextSession: nextSession.id,
    oldSelect: oldSelect.id,
    newSelect: newSelect.id,
    ask: ask.id,
    warm: [...warm.keys()],
    scopes,
    probe: `http://127.0.0.1:${probe.addr.port}`,
    capacity: { ...FETCH_SLOTS, legacy: 1 },
  };
  const command = new Deno.Command("node", {
    args: [
      "--experimental-strip-types",
      "tests/browser/tooling/transcript-admission-browser.ts",
      JSON.stringify(fixture),
    ],
    stdout: "inherit",
    stderr: "inherit",
    signal: AbortSignal.timeout(360_000),
  });
  try {
    assertEquals((await command.output()).code, 0);
  } finally {
    unlock.resolve();
    unlockScope.resolve();
    fake.releaseAll();
  }
});

async function startPrompt(
  native: Awaited<ReturnType<typeof createScale>>,
  row: { id: string; nativeID: string; directory: string },
  text: string,
) {
  if (native instanceof V2SessionScale) {
    await native.native.prompt(row.id, text);
  } else {
    await native.request(`/session/${row.nativeID}/prompt_async`, {
      method: "POST",
      directory: row.directory,
      body: {
        model: { providerID: "fake", modelID: "scripted" },
        parts: [{ type: "text", text }],
      },
    });
  }
}

async function waitForRelease(
  release: Promise<void>,
  signal?: AbortSignal,
) {
  if (!signal) return await release;
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<void>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([release, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** The legacy document must have a real loopback origin, not a synthetic
 * Playwright response: Chromium otherwise blocks its socket before hello. */
function serveLegacyPage(assets: string, api: string): string {
  const sockets = new Set<WebSocket>();
  const server = serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    async (request) => {
      const { pathname, search } = new URL(request.url);
      if (pathname === "/api/ws") {
        const upstream = new WebSocket(
          api.replace(/^http:/, "ws:") + pathname + search,
          {
            origin: api,
          },
        );
        sockets.add(upstream);
        upstream.once("close", () => sockets.delete(upstream));
        const connected = await new Promise<boolean>((resolve) => {
          upstream.once("open", () => resolve(true));
          upstream.once("error", () => resolve(false));
        });
        if (!connected) return new Response(null, { status: 502 });
        const { socket, response } = Deno.upgradeWebSocket(request);
        socket.onmessage = (event) => upstream.send(event.data);
        socket.onclose = () => upstream.close();
        socket.onerror = () => upstream.close();
        upstream.on("message", (value, binary) => {
          if (socket.readyState === 1) {
            socket.send(
              binary ? Uint8Array.from(value as Uint8Array) : String(value),
            );
          }
        });
        upstream.on("close", () => socket.close());
        return response;
      }
      const product = pathname.startsWith("/api/");
      const headers = new Headers(request.headers);
      if (product) headers.set("Origin", api);
      headers.delete("Host");
      const incoming = new Request(request, { headers });
      return await fetch(
        new Request(
          new URL(pathname + search, product ? api : assets),
          incoming,
        ),
      );
    },
  );
  resources().defer("legacy browser sockets", () => {
    for (const socket of sockets) socket.close();
  });
  return `http://127.0.0.1:${server.addr.port}`;
}
