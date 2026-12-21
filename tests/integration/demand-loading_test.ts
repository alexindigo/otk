// SPDX-License-Identifier: LGPL-3.0-only
import { hostedRegistration } from "../support/hosted-registration.ts";
import { assert, assertEquals, assertObjectMatch } from "@std/assert";
import { join } from "@std/path";
import { start } from "../../main.ts";
import { cfg } from "../support/config.ts";
import { waitFor } from "../support/opencode.ts";
import { bounded, resources, tempDir, test } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";
import { assertIdentityFields } from "../support/identity-assertions.ts";
import { DatabaseSync } from "node:sqlite";
import type { SessionListPage } from "@otk/protocol";
import type { DigestPressure } from "../../core/digest/protocol.ts";
import { DigestBridge } from "../../core/digest/bridge.ts";
import { InboxFeature } from "../../core/features/inbox.ts";
import { providerAreaPath } from "../../core/digest/provider-area.ts";
import { sessionListReadCodec } from "@otk/harness";
import { coreBackendFixture } from "../support/core-backend.ts";
import { startWithManualWorkerClock } from "../fixtures/core/manual-worker-clock.ts";
import { BootstrapDb, registration } from "@otk/harness-opencode-v1";
import { hostedAdmission } from "../../core/reports/admission.ts";
import { v1ReadCodecs } from "../../core/digest/v1-read-codecs.ts";

// The native's project directory exists: a missing one has no known repository.
const idle = Deno.makeTempDirSync({ prefix: "demand-project-" });
globalThis.addEventListener("unload", () => Deno.removeSync(idle));

test("@load @messages @transport idle prefetch serves the next older batch with zero native HTTP or SQL reads", async () => {
  const native = await nativeFixture(1, true, 30);
  native.settings.messages.prefetchms = 1000;
  native.settings.digest.idlems = 100;
  native.release();
  const insert = native.db!.prepare(
    "INSERT INTO message(id,session_id,data) VALUES(?,?,?)",
  );
  for (let i = 0; i < 30; i++) {
    insert.run(
      `msg_${String(i).padStart(3, "0")}`,
      "ses_idle0",
      JSON.stringify({ role: "user", time: { created: i + 1 } }),
    );
  }
  const errors: string[] = [], samples: DigestPressure[] = [];
  const bridge = new DigestBridge({
    statePath: join(native.root, "prefetch-state"),
    provider: "opencode-v1",
    reads: v1ReadCodecs,
    native: {
      harness: native.settings.harness,
      index: native.settings.index,
      attachments: native.settings.attachments,
    },
    policy: {
      ...native.settings.digest,
      batch: 100,
      slicems: 1000,
    },
    publish() {},
    pressure: (value) => samples.push(value),
    diagnostic: (error) => errors.push(String(error)),
  });
  let metadataReads = 0, prefetched = false;
  const readMetadata = BootstrapDb.prototype.transcriptMetadata;
  BootstrapDb.prototype.transcriptMetadata = function observeMetadata(
    ...args
  ) {
    const value = readMetadata.apply(this, args);
    if (this.file === native.settings.harness.db) {
      metadataReads++;
      if (args[3]?.messageID === "msg_010" && value) prefetched = true;
    }
    return value;
  };
  const declared = registration(native.settings, fetch);
  const adapter = hostedRegistration(
    {
      ...declared,
      create(context) {
        return declared.create({
          ...context,
          admission: hostedAdmission(bridge.admission.bind(bridge)),
        });
      },
    },
    native.settings.messages,
  );
  try {
    bridge.scope("prefetch-viewer", { sessions: [] });
    bridge.requested();
    await bridge.start();
    await bridge.projects(1, new AbortController().signal);
    const first = await adapter.core.listMessages("opcv1-ses_idle0", {});
    assertEquals(first.session.id, "opcv1-ses_idle0");
    assertEquals(
      first.items.map((m) => m.id),
      Array.from(
        { length: 10 },
        (_, i) => `msg_${String(i + 20).padStart(3, "0")}`,
      ),
    );
    await waitFor(() => native.reads(), (n) => n === 2);
    await waitFor(() => prefetched, Boolean);
    // A following essential read joins all prior bounded native/metadata work.
    await bridge.transcriptMetadata(
      "opcv1-ses_idle0",
      [],
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    bridge.requested();
    const before = native.reads();
    const httpBefore = [...native.requests];
    const metadataBefore = metadataReads;
    const sqlBefore = JSON.stringify(samples.at(-1)?.nativeReads);
    const second = await adapter.core.listMessages("opcv1-ses_idle0", {
      before: first.older!,
    });
    assertEquals(
      second.items.map((m) => m.id),
      Array.from(
        { length: 10 },
        (_, i) => `msg_${String(i + 10).padStart(3, "0")}`,
      ),
    );
    assertEquals(native.reads(), before);
    assertEquals([...native.requests], httpBefore);
    assertEquals(
      metadataReads,
      metadataBefore,
      "cached scalar metadata must skip the native SQL read",
    );
    assertEquals(JSON.stringify(samples.at(-1)?.nativeReads), sqlBefore);
    assertEquals(second.prompt, first.prompt);
    assertEquals(errors, []);
    console.info("Q6: newest=10, older=10, cache-hit native HTTP=0, SQL=0");
    bridge.release("prefetch-viewer");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const expiredBefore = native.reads();
    const expired = await adapter.core.listMessages("opcv1-ses_idle0", {
      before: first.older!,
    });
    assertEquals(expired.items.map((m) => m.id), second.items.map((m) => m.id));
    assertEquals(
      native.reads(),
      expiredBefore + 1,
      "expired entries require a fresh native batch",
    );
  } finally {
    BootstrapDb.prototype.transcriptMetadata = readMetadata;
    await adapter.core.stop();
    await bridge.stop();
  }
});

test("@load @sessions @messages @transport replies complete only their requested boundary after held-source loading", async () => {
  const root = await tempDir("boundary-replies-");
  const f = await coreBackendFixture(root);
  const release = Promise.withResolvers<void>();
  resources().defer("held boundary source", () => release.resolve());
  for (const key of ["getSession", "listMessages", "listSessions"] as const) {
    const read = f.app.backend.core[key].bind(f.app.backend.core);
    f.app.backend.core[key] = (async (...args: unknown[]) => {
      await release.promise;
      return await (read as (...args: unknown[]) => unknown)(...args);
    }) as never;
  }
  const client = new WsClient(f.url);
  await client.connect(root);
  const metadata = client.rpc<import("@otk/protocol").RpcResult<"session.get">>(
    "session.get",
    { sessionID: f.session.id },
  );
  const messages = client.rpc<
    import("@otk/protocol").RpcResult<"session.messages">
  >("session.messages", { sessionID: f.session.id });
  const list = client.rpc<SessionListPage>("sessions.list", {
    directory: root,
  });
  await waitFor(
    () => client.frames.filter((frame) => frame.t === "load.chunk").length,
    (count) => count === 3,
  );
  const loading = client.frames.filter((frame) => frame.t === "load.chunk");
  assertEquals(loading.map((frame) => frame.load.state), [
    "loading",
    "loading",
    "loading",
  ]);
  assertEquals(
    client.frames.filter((frame) => frame.t === "request.result").length,
    0,
  );
  release.resolve();
  const replies = await Promise.all([metadata, messages, list]);
  for (const reply of replies) {
    const first = loading.find((frame) => frame.load.id === reply.load.id)!;
    assert(first);
    assertEquals(reply.load.state, "complete");
    assertEquals(reply.load.scope, first.load.scope);
    assertEquals(reply.load.boundary, first.load.boundary);
    assert(reply.load.revision > first.load.revision);
  }
  assert(!("kind" in replies[1]));
  assertEquals(replies[1].items[0].id, "message");
});

async function nativeFixture(
  population = 6,
  sql = false,
  messageCount?: number,
) {
  const root = await tempDir("demand-idle-");
  const sessions = Array.from({ length: population }, (_, i) => ({
    id: `ses_idle${i}`,
    projectID: "idle",
    directory: idle,
    title: `Idle ${i}`,
    time: { created: 1, updated: Date.now() - i },
  }));
  const file = join(root, "native.db");
  const db = sql ? new DatabaseSync(file) : undefined;
  if (db) {
    db.exec(
      `CREATE TABLE project(id TEXT PRIMARY KEY,worktree TEXT); INSERT INTO project VALUES('idle','${idle}'); CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,project_id TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER); CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT); CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,data TEXT); CREATE INDEX session_list ON session(directory,time_updated DESC,id DESC)`,
    );
    const insert = db.prepare(
      // Match native collection ordering without changing fixture insert shapes.
      "INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL)",
    );
    db.exec(
      "ALTER TABLE message ADD COLUMN time_created INTEGER GENERATED ALWAYS AS (json_extract(data,'$.time.created')) VIRTUAL; CREATE INDEX message_order ON message(session_id,time_created,id)",
    );
    db.exec("BEGIN");
    for (const session of sessions) {
      insert.run(
        session.id,
        session.directory,
        session.projectID,
        session.title,
        session.time.created,
        session.time.updated,
      );
    }
    db.exec("COMMIT");
    resources().defer("list source database", () => db.close());
  }
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let reads = 0, hold = true;
  const requests = new Map<string, number>();
  const release = Promise.withResolvers<void>();
  const emit = (type: string, properties: unknown) => {
    const data = new TextEncoder().encode(
      `data: ${
        JSON.stringify({ directory: idle, payload: { type, properties } })
      }\n\n`,
    );
    for (const stream of streams) stream.enqueue(data);
  };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url), path = url.pathname;
      requests.set(path, (requests.get(path) ?? 0) + 1);
      if (path === "/project") {
        return Response.json([{ id: "idle", worktree: idle }]);
      }
      if (path === "/global/health") {
        return Response.json({
          healthy: true,
          version: "1.18.34",
        });
      }
      if (path === "/global/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              streams.add(controller);
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"payload":{"type":"server.connected","properties":{}}}\n\n',
                ),
              );
              request.signal.addEventListener("abort", () => {
                streams.delete(controller);
                try {
                  controller.close();
                } catch { /* Already cancelled. */ }
              }, { once: true });
            },
            cancel() {/* The request abort retires its stream. */},
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (path === "/experimental/session") {
        const limit = Number(url.searchParams.get("limit") ?? 200);
        return Response.json(sessions.slice(0, limit));
      }
      if (path === "/session/status") return Response.json({});
      if (path === "/permission" || path === "/question") {
        return Response.json(
          [],
        );
      }
      const session = sessions.find((s) =>
        path === `/session/${s.id}` || path === `/session/${s.id}/message`
      );
      if (session && !path.endsWith("/message")) return Response.json(session);
      if (session) {
        reads++;
        if (hold) {
          await Promise.race([
            release.promise,
            new Promise<void>((resolve) => {
              if (request.signal.aborted) resolve();
              else {request.signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });}
            }),
          ]);
        }
        if (messageCount !== undefined) {
          const end = Number(url.searchParams.get("before") ?? messageCount),
            limit = Number(url.searchParams.get("limit"));
          const begin = Math.max(0, end - limit);
          return Response.json(
            Array.from(
              { length: end - begin },
              (_, i) => ({
                info: {
                  id: `msg_${String(begin + i).padStart(3, "0")}`,
                  sessionID: session.id,
                  role: "user",
                  time: { created: begin + i + 1 },
                },
                parts: [],
              }),
            ),
            { headers: begin ? { "x-next-cursor": String(begin) } : {} },
          );
        }
        return url.searchParams.has("before")
          ? Response.json([])
          : Response.json([{
            info: {
              id: "msg_one",
              sessionID: session.id,
              role: "user",
              time: { created: 1 },
            },
            parts: [],
          }], { headers: { "x-next-cursor": "older" } });
      }
      return Response.json([]);
    },
  );
  resources().defer("idle fake native", async () => {
    release.resolve();
    for (const stream of streams) {
      try {
        stream.close();
      } catch { /* Cancelled. */ }
    }
    streams.clear();
    await server.shutdown();
  });
  const settings = cfg();
  settings.auth.type = "none";
  settings.server.port = 0;
  settings.state.path = join(root, "state");
  // The fake owns V1 HTTP, events and SQL regardless of ambient discovery.
  settings.harness.type = "opencode-v1";
  settings.harness.url = `http://127.0.0.1:${server.addr.port}`;
  settings.harness.db = sql ? file : join(root, "absent.db");
  settings.digest = {
    ...settings.digest,
    idlems: 500,
    parallel: 2,
    batch: 2,
    cpu: 1,
    memoryreserve: 1,
  };
  return {
    root,
    requests,
    settings,
    db,
    reads: () => reads,
    emit,
    release() {
      hold = false;
      release.resolve();
    },
  };
}

/** Substitute only the digest module during this bridge's Worker construction. */
async function startWithDigestCoverageHold(
  bridge: DigestBridge,
  owner: string,
  sessionID: string,
): Promise<void> {
  const NativeWorker = globalThis.Worker;
  const module = new URL("../../core/digest/worker.ts", import.meta.url);
  const bootstrap = new URL(
    "../fixtures/core/digest-coverage-hold-worker.ts",
    import.meta.url,
  );
  bootstrap.searchParams.set("owner", owner);
  bootstrap.searchParams.set("sessionID", sessionID);
  globalThis.Worker = class extends NativeWorker {
    constructor(specifier: string | URL, options?: WorkerOptions) {
      super(String(specifier) === module.href ? bootstrap : specifier, options);
    }
  };
  try {
    return await bridge.start();
  } finally {
    globalThis.Worker = NativeWorker;
  }
}

test("@load @sessions @messages metadata demand stops newest-first at its boundary, extends older, drains high then normal then source discovery", async () => {
  const native = await nativeFixture(5, true);
  const source = native.db!;
  source.exec("UPDATE session SET directory='/other' WHERE id='ses_idle3'");
  source.exec("UPDATE session SET directory='/inactive' WHERE id='ses_idle4'");
  const insert = source.prepare(
    "INSERT INTO message(id,session_id,data) VALUES(?,?,?)",
  );
  for (let i = 0; i < 8; i++) {
    insert.run(
      `msg_${i}`,
      "ses_idle0",
      JSON.stringify({
        role: "assistant",
        parentID: "prompt",
        providerID: "fake",
        modelID: "scripted",
        time: { created: i + 1, completed: i + 2 },
        cost: .25,
        tokens: {
          input: 1,
          output: 2,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      }),
    );
  }
  for (let i = 1; i < 5; i++) {
    insert.run(
      `other_${i}`,
      `ses_idle${i}`,
      JSON.stringify({ role: "user", time: { created: 1 } }),
    );
  }
  const statePath = join(native.root, "cursor-state");
  const publications: { id: string; count?: number; ready: boolean }[] = [];
  const samples: DigestPressure[] = [], errors: string[] = [];
  const bridge = new DigestBridge({
    statePath,
    provider: "opencode-v1",
    reads: { "sessions.list": sessionListReadCodec },
    native: {
      harness: native.settings.harness,
      index: native.settings.index,
      attachments: native.settings.attachments,
    },
    policy: {
      ...native.settings.digest,
      idlems: 1500,
      parallel: 1,
      batch: 2,
      slicems: 1000,
    },
    publish: (value) =>
      publications.push({
        id: value.sessionID,
        count: value.delta.summary.messageCount,
        ready: value.delta.summary.state === "ready",
      }),
    pressure: (value) => samples.push(value),
    diagnostic: (error) => errors.push(String(error)),
  });
  const owner = "cursor-viewer";
  const id = "opcv1-ses_idle0";
  function setPageHold(pendingPage: boolean) {
    bridge.scope(owner, { sessions: [], pendingPage });
  }
  let derived: DatabaseSync | undefined;
  let reader: DatabaseSync | undefined;
  try {
    bridge.discoveryProject("/inactive", false);
    // The fixture's HTTP hold does not fence direct SQLite reads.
    setPageHold(true);
    bridge.requested();
    await startWithDigestCoverageHold(bridge, owner, id);
    await bridge.projects(1, new AbortController().signal);
    const signal = new AbortController().signal;
    const newest = { messageID: "msg_5", created: 6 };
    const older = { messageID: "msg_3", created: 4 };
    await bridge.transcriptMetadata(id, [], signal, undefined, newest);
    derived = new DatabaseSync(join(statePath, "digest.db"), {
      readOnly: true,
    });
    reader = new DatabaseSync(
      join(providerAreaPath(statePath, bridge.options.provider), "digest.db"),
      { readOnly: true },
    );
    const messages = () =>
      reader!.prepare(
        "SELECT message_id FROM opcv1_messages WHERE session_id='opcv1-ses_idle0' ORDER BY time_created DESC,message_id DESC",
      ).all().map((r) => r.message_id);
    const waitForRows = (expected: string[]) =>
      waitFor(messages, (rows) =>
        rows.length === expected.length &&
        rows.every((row, index) => row === expected[index]));
    assertEquals(messages(), [], "metadata settles before coverage starts");
    bridge.requestTranscriptCoverage(id, "attention", newest);
    setPageHold(false);
    const firstRows = ["msg_7", "msg_6", "msg_5"];
    assertEquals(await waitForRows(firstRows), firstRows);
    assertEquals(
      derived.prepare(
        "SELECT state FROM digest_sessions WHERE id='opcv1-ses_idle0'",
      ).get()?.state,
      "digesting",
    );
    bridge.requested();
    await bridge.transcriptMetadata(id, [], signal, undefined, older);
    assertEquals(messages(), firstRows, "metadata does not extend coverage");
    bridge.requestTranscriptCoverage(id, "attention", older);
    setPageHold(false);
    const extendedRows = [...firstRows, "msg_4", "msg_3"];
    assertEquals(await waitForRows(extendedRows), extendedRows);
    assertEquals(
      reader.prepare(
        "SELECT complete_revision FROM opcv1_scan WHERE session_id='opcv1-ses_idle0'",
      ).get()?.complete_revision,
      null,
    );
    await bridge.read("sessions.list", {
      directory: idle,
      query: "Idle 1",
      limit: 1,
    }, { owner: "normal-list", priority: "user", signal });
    const edge = await waitFor(
      () => publications.findIndex((p) => p.id === id && (p.count ?? 0) >= 5),
      (index) => index >= 0,
    );
    assertEquals(publications[edge].count, 5);
    assertEquals(messages(), extendedRows, "the bounded prefix is still held");
    assertEquals(samples.at(-1)?.nativeReads?.["session-discovery"] ?? 0, 0);
    setPageHold(false);
    await waitFor(
      () => publications.filter((p) => p.ready).map((p) => p.id),
      (ids) => new Set(ids).size === 4,
    );
    const ready = [
      ...new Set(publications.filter((p) => p.ready).map((p) => p.id)),
    ];
    assertEquals(ready.slice(0, 2), ["opcv1-ses_idle0", "opcv1-ses_idle1"]);
    const highChunks = publications.slice(edge + 1).filter((p) =>
      p.id === id && p.count !== undefined
    );
    assertEquals(highChunks.map((p) => p.count), [7, 8]);
    await waitFor(() => samples.at(-1)?.queued, (value) => value === 0);
    assertEquals(errors, []);
    assertEquals(messages().length, 8);
    assertEquals(
      derived.prepare(
        "SELECT 1 FROM digest_sessions WHERE id='opcv1-ses_idle4'",
      ).get(),
      undefined,
    );
    console.log(
      JSON.stringify({
        requested: 3,
        extended: 5,
        idleChunks: highChunks.map((p) => p.count),
        readyOrder: ready,
        sourceSlices: samples.at(-1)?.nativeReads?.["session-discovery"],
      }),
    );
  } finally {
    derived?.close();
    reader?.close();
    await bridge.stop();
  }
});

test("@load @sessions @attention project-only cold and warm startup seeds an untracked Active project and 130 lamp-free templates without population reads", async () => {
  const native = await nativeFixture(1, true);
  native.settings.digest.idlems = 60000;
  const templates = join(native.root, "templates");
  await Deno.mkdir(templates);
  for (let i = 0; i < 130; i++) await Deno.mkdir(join(templates, `empty-${i}`));
  let samples: DigestPressure[] = [];
  let app = await start(native.settings, {
    section() {},
    pressure: (value) => samples.push(value),
  });
  let client = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
  const snapshot = async () =>
    (await client.rpc<import("@otk/protocol").InboxBaseline>("inbox.get", {}))
      .inbox;
  const noPopulation = () => {
    assertEquals(native.requests.get("/experimental/session") ?? 0, 0);
    assertEquals(native.reads(), 0);
    for (const key of ["catalog", "empty", "headers", "helpers", "tools"]) {
      assertEquals(samples.at(-1)?.nativeReads?.[key] ?? 0, 0, key);
    }
  };
  try {
    await client.connect();
    await waitFor(
      () => app.connections.harnessState,
      (value) => value === "connected",
    );
    await client.rpc("projects.templates", {
      templates: [templates + "/{project}"],
    });
    await waitFor(snapshot, (value) => value.discovered?.length === 130);
    const first = await snapshot();
    // Topology is now additive; scalar authority and no-population reads stay exact.
    const direct: import("@otk/protocol").ProjectSummaryFacts = {
      directory: idle,
      hasSessions: true,
      status: "none",
      sessionCount: 1,
      unseenCount: 0,
      lastActivity: Number(
        native.db!.prepare("SELECT time_updated FROM session").get()!
          .time_updated,
      ),
      authority: "current",
    };
    assertObjectMatch(first.summaries![idle], {
      ...direct,
      topology: {
        repoID: "idle",
        canonicalRoot: idle,
        leafDirectory: idle,
      },
      scopes: [idle],
      direct,
    });
    assertEquals(first.summaries![idle].scopes, [idle]);
    assertEquals(first.projects, []);
    assertEquals(
      [...app.index.values()].length,
      0,
      "ordinary sessions are not replayed",
    );
    for (const directory of first.discovered!) {
      assertEquals(first.summaries?.[directory]?.hasSessions, false);
    }
    noPopulation();
    await client.rpc("projects.inactive", {
      directory: idle,
      inactive: true,
    });
    assertEquals(
      (await snapshot()).projects.find((p) => p.directory === idle)
        ?.inactive,
      true,
    );
    native.emit("session.status", {
      sessionID: "ses_idle0",
      status: { type: "busy" },
    });
    await waitFor(
      snapshot,
      (value) =>
        value.summaries?.[idle]?.status === "working" &&
        !value.projects.find((p) => p.directory === idle)?.inactive,
    );
    native.emit("message.updated", {
      info: {
        id: "msg_finish",
        sessionID: "ses_idle0",
        role: "assistant",
        agent: "build",
        time: { created: 10, completed: 20 },
      },
    });
    native.emit("session.status", {
      sessionID: "ses_idle0",
      status: { type: "idle" },
    });
    await waitFor(
      snapshot,
      (value) => value.summaries?.[idle]?.status === "finished",
    );
    await client.close();
    await app.stop();
    native.requests.clear();
    samples = [];
    // The native fixture persists what its earlier live terminal event conveyed.
    native.db!.prepare("INSERT INTO message(id,session_id,data) VALUES(?,?,?)")
      .run(
        "msg_finish",
        "ses_idle0",
        JSON.stringify({
          role: "assistant",
          time: { created: 10, completed: 20 },
        }),
      );
    let restart: Awaited<ReturnType<typeof start>> | undefined;
    const history = Promise.withResolvers<void>();
    let atReady: {
      status?: string | null;
      unseen?: number | null;
      indexed: number;
    } | undefined;
    app = restart = await start(
      native.settings,
      {
        section() {},
        pressure: (value) => samples.push(value),
      },
      undefined,
      undefined,
      (phase) => {
        if (phase === "native-ready") {
          const inbox = restart?.connections.sources.find((s) =>
            s instanceof InboxFeature
          );
          const summary = inbox?.get().summaries?.[idle];
          atReady = {
            status: summary?.status,
            unseen: summary?.unseenCount,
            indexed: restart ? [...restart.index.values()].length : -1,
          };
        } else if (phase === "history-complete") history.resolve();
      },
    );
    client = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
    await client.connect();
    await waitFor(
      () => app.connections.harnessState,
      (value) => value === "connected",
    );
    assertEquals(atReady, { status: "finished", unseen: 1, indexed: 0 });
    assertEquals(
      (await snapshot()).summaries?.[idle]?.status,
      "finished",
      "never-demanded unseen work survives restart",
    );
    await bounded(
      "terminal-only row joins post-ready history",
      history.promise,
    );
    assertEquals(
      [...app.index.values()].length,
      1,
      "only the persisted unseen identity is retained",
    );
    noPopulation();
    await client.rpc("sessions.seen", {
      sessionID: "opcv1-ses_idle0",
      terminal: 20,
    });
    const page = await client.rpc<SessionListPage>("sessions.list", {
      directory: idle,
    });
    assertEquals(page.items.length, 1);
    assertEquals(
      (await snapshot()).summaries?.[idle]?.sessionCount,
      1,
      "keyed hydration does not add population",
    );
    await client.close();
    await app.stop();
    native.requests.clear();
    samples = [];
    const warmReady = Promise.withResolvers<number>();
    let warm: Awaited<ReturnType<typeof start>> | undefined;
    app = warm = await start(
      native.settings,
      {
        section() {},
        pressure: (value) => samples.push(value),
      },
      undefined,
      undefined,
      (phase) => {
        if (phase === "native-ready") {
          warmReady.resolve(warm ? [...warm.index.values()].length : -1);
        }
      },
    );
    client = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
    await client.connect();
    await waitFor(
      () => app.connections.harnessState,
      (value) => value === "connected",
    );
    assertEquals(
      await bounded("warm native readiness sample", warmReady.promise),
      0,
      "warm startup does not replay retained catalog",
    );
    assertEquals((await snapshot()).summaries?.[idle]?.hasSessions, true);
    noPopulation();
    console.info("Q1 PROOF", {
      templates: 130,
      activeProjects: 1,
      coldCatalogReads: 0,
      warmCatalogReads: 0,
      headerReads: 0,
      helperReads: 0,
      populationReplay: 0,
    });
  } finally {
    await client.close();
    await app.stop();
  }
});

test("@load @sessions @transport project demand completes its native page while startup history is held", async () => {
  const native = await nativeFixture(500, true);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = DigestBridge.prototype.readerStatus;
  DigestBridge.prototype.readerStatus = function holdTerminalHistory(
    ready: boolean,
    replace?: boolean,
  ): void {
    if (
      ready && this.options.statePath === native.settings.state.path
    ) {
      entered.resolve();
      void release.promise.then(() => {
        original.call(this, ready, replace);
      });
      return;
    }
    original.call(this, ready, replace);
  };
  let app: Awaited<ReturnType<typeof start>> | undefined;
  let client: WsClient | undefined;
  try {
    app = await start(native.settings);
    await entered.promise;
    assert(app.instances.default.nativeReady);
    assert(app.instances.default.historyPending);
    client = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
    await client.connect(idle);
    const page = await client.rpc<SessionListPage>("sessions.list", {
      directory: idle,
    });
    assertEquals(page.items.length, 20);
    assertEquals(page.load.state, "complete");
    assertEquals(page.load.boundary, { kind: "page", limit: 20 });
    assert(page.older);
    assert(app.instances.default.historyPending);
  } finally {
    release.resolve();
    DigestBridge.prototype.readerStatus = original;
    await client?.close();
    await app?.stop();
  }
});

test("@load @sessions @transport project demand returns 20 of 500, bounded SQL independent of unrelated growth, then exactly one idle high-priority successor", async () => {
  const native = await nativeFixture(500, true);
  native.settings.digest = {
    ...native.settings.digest,
    batch: 100,
    idlems: 2000,
    publishrows: 20,
  };
  const samples: DigestPressure[] = [];
  const app = await start(native.settings, {
    section() {},
    pressure: (value) => samples.push(value),
  });
  const client = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
  try {
    await client.connect(idle);
    await waitFor(
      () => app.connections.harnessState,
      (state) => state === "connected",
    );
    const page = await client.rpc<SessionListPage>("sessions.list", {
      directory: idle,
    });
    assertEquals(page.items.length, 20);
    assertEquals(page.load.state, "complete");
    assertEquals(page.load.boundary, { kind: "page", limit: 20 });
    assert(page.older);
    const chunk = client.frames.find((frame) => frame.t === "load.chunk");
    assert(chunk?.t === "load.chunk");
    assert(chunk.data.kind === "session-list");
    assertEquals(chunk.load.state, "loading");
    assertEquals(chunk.data.items, []);
    const reads = () => samples.at(-1)?.nativeReads?.["session-list"] ?? 0;
    await waitFor(reads, (value) => value >= 1);
    await waitFor(reads, (value) => value === 2);
    const second = await client.rpc<SessionListPage>("sessions.list", {
      directory: idle,
      before: page.older,
    });
    assertEquals(second.items.length, 20);
    assertEquals(
      new Set([...page.items, ...second.items].map((item) => item.id)).size,
      40,
    );
    assertEquals(
      reads(),
      2,
      "consuming the idle-prefetched page 2 performs zero list-row reads",
    );
    const insert = native.db!.prepare(
      "INSERT INTO session VALUES(?,NULL,'/unrelated','other','Other',1,2,NULL)",
    );
    native.db!.exec("BEGIN");
    for (let i = 0; i < 5000; i++) insert.run(`unrelated_${i}`);
    native.db!.exec("COMMIT");
    const filtered = await client.rpc<SessionListPage>("sessions.list", {
      directory: idle,
      query: "Idle",
    });
    assertEquals(
      filtered.items.map((item) => item.id),
      page.items.map((item) => item.id),
    );
    await waitFor(reads, (value) => value >= 3);
    // Consuming page 2 admits page 3; the second query admits only its own page 2.
    await waitFor(reads, (value) => value === 5);
    const before = reads();
    assertEquals(second.load.state, "complete");
    const remembered = await client.rpc<{ id: string; directory: string }[]>(
      "sessions.identities",
      { ids: ["opcv1-ses_idle499"] },
    );
    assertIdentityFields(remembered, [{
      id: "opcv1-ses_idle499",
      directory: idle,
    }]);
    assertEquals(reads(), before, "point validation never enumerates a list");
    console.info(
      JSON.stringify({
        q3: {
          population: 500,
          unrelated: 5000,
          pageSize: page.items.length,
          boundedListQueries: before,
          page2NativeReads: 0,
        },
      }),
    );
  } finally {
    await client.close();
    await app.stop();
  }
});

test("@load @transport @attention real client ingress postpones idle batches, passive acknowledgements do not, and a new request parks the next chunk", async () => {
  const native = await nativeFixture();
  const { idlems } = native.settings.digest;
  const pressure: DigestPressure[] = [];
  const { value: app, advanceTo } = await startWithManualWorkerClock(
    new URL("../../core/digest/worker.ts", import.meta.url),
    () =>
      start(native.settings, {
        section() {},
        pressure: (sample) => pressure.push(sample),
      }),
  );
  const url = `http://127.0.0.1:${app.server.addr.port}`;
  const client = new WsClient(url);
  const sessionID = "opcv1-ses_idle0";
  try {
    await waitFor(
      () => app.connections.harnessState,
      (state) => state === "connected",
    );
    // Q1 removes startup admission; demand one unfinished entry to retain this proof's single-chunk fence.
    await app.backend.core.listSessions({ directory: idle, limit: 1 });
    await waitFor(() => [...app.index.values()].length, (n) => n === 1);
    assertEquals(
      native.reads(),
      0,
      "no welcomed viewer means no optional acquisition",
    );
    await client.connect();
    // Renew ingress before the welcome's idle boundary, then cross that old
    // boundary while the worker's clock is still inside the renewed window.
    const renewedAt = idlems - 1;
    await advanceTo(renewedAt);
    const prefs = client.rpc("prefs.get", {});
    const layout = client.rpc("layout.patch", {});
    client.lease({ directory: idle, crumbs: [], rows: [] });
    client.send({ t: "request.resume", items: [] });
    client.send({ t: "request.release", refs: [] });
    const settled = await Promise.allSettled([
      prefs,
      layout,
      client.rpc("prefs.get", {}),
      fetch(url + "/api/session").then((response) => response.text()),
      fetch(url + "/").then((response) => response.text()),
    ]);
    for (const response of settled) {
      if (response.status === "rejected") throw response.reason;
    }
    await advanceTo(idlems);
    await waitForParkedBatch(0);
    assertEquals(native.reads(), 0, "active requests postpone the first batch");

    native.emit("session.status", {
      sessionID: "ses_idle0",
      status: { type: "busy" },
    });
    await waitFor(
      () => app.index.getMetadata(sessionID)?.status,
      (s) => s === "busy",
    );
    assertEquals(
      native.reads(),
      0,
      "lamp activity cannot bypass idle for header work",
    );
    client.send({ t: "pong" });
    client.send({ t: "request.received", refs: [] });
    // A rejected frame acknowledges server processing of the preceding frames
    // on this socket without itself counting as active ingress.
    client.send({ t: "request.resume", items: "invalid" });
    await client.wait((frame) => frame.t === "error" && frame.code === "frame");
    const firstIdle = renewedAt + idlems;
    await advanceTo(firstIdle);
    await waitFor(native.reads, (n) => n === 1);

    await client.rpc("layout.patch", {});
    await advanceTo(firstIdle); // Fence the worker's receipt without advancing time.
    native.release();
    // The admitted chunk still publishes. Then the worker reports queued work
    // with no executing turn, held publication credit or native read.
    await waitFor(
      () => app.index.get(sessionID)?.digest.messageCount,
      (n) => n === 1,
    );
    await waitForParkedBatch(1);
    assertEquals(
      native.reads(),
      1,
      "admitted chunk drains; its successor waits for idle",
    );
    await advanceTo(firstIdle + idlems);
    await waitFor(
      () => [...app.index.values()].every((e) => e.digest.state === "ready"),
      Boolean,
    );
    assert(native.reads() > 1);
    console.info("Q2 IDLE PROOF", {
      optionalDuringRequests: 0,
      firstChunkReads: 1,
      finalReads: native.reads(),
      parallel: native.settings.digest.parallel,
    });
  } finally {
    native.release();
    await client.close();
    await app.stop();
  }

  async function waitForParkedBatch(expectedReads: number) {
    const observed = pressure.length;
    await waitFor(
      () => pressure.slice(observed),
      (samples) =>
        native.reads() > expectedReads ||
        samples.some((sample) =>
          sample.queued > 0 && sample.active === 0 &&
          sample.nativeActive === 0 &&
          sample.publicationWaiting === 0 && sample.heldCredits === 0
        ),
    );
  }
});

for (const background of [false, true]) {
  test(`@load @transport @attention disconnected background=${background} preserves lamp facts and controls optional backfill`, async () => {
    const native = await nativeFixture();
    native.settings.digest.background = background;
    const app = await start(native.settings);
    try {
      await waitFor(
        () => app.connections.harnessState,
        (state) => state === "connected",
      );
      // Q1 removes startup admission; seed this Q2 scheduling proof through explicit list demand.
      await app.backend.core.listSessions({ directory: idle, limit: 6 });
      await waitFor(() => [...app.index.values()].length, (n) => n === 6);
      native.emit("session.status", {
        sessionID: "ses_idle0",
        status: { type: "busy" },
      });
      await waitFor(
        () => app.index.getMetadata("opcv1-ses_idle0")?.status,
        (s) => s === "busy",
      );
      native.release();
      if (background) {
        await waitFor(
          () =>
            [...app.index.values()].every((e) => e.digest.state === "ready"),
          Boolean,
        );
        assert(native.reads() > 0);
      } else {
        await new Promise((resolve) =>
          setTimeout(resolve, native.settings.digest.idlems + 50)
        );
        assertEquals(native.reads(), 0);
      }
      native.emit("session.status", {
        sessionID: "ses_idle0",
        status: { type: "idle" },
      });
      await waitFor(
        () => app.index.getMetadata("opcv1-ses_idle0")?.status,
        (s) => s === "idle",
      );
      console.info("Q2 DISCONNECTED PROOF", {
        background,
        optionalReads: native.reads(),
        lamp: app.index.getMetadata("opcv1-ses_idle0")?.status,
      });
    } finally {
      native.release();
      await app.stop();
    }
  });
}
