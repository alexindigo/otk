// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import type {
  Admission,
  EnvironmentView,
  ReaderReadInput,
  SessionID,
} from "@otk/contract";
import { DigestBridge } from "../../../core/digest/bridge.ts";
import { v2DigestBinding } from "../../../core/digest/providers.ts";
import type { AgentColor } from "../catalog-facts.ts";
import { registration } from "../registration.ts";
import { hydrateResyncOwners } from "../resync-owners.ts";
import { runBoundedConcurrency } from "../startup-chunks.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";

Deno.test("runBoundedConcurrency bounds peak parallelism across async workers", async () => {
  let active = 0;
  let peak = 0;
  const completed: number[] = [];
  await runBoundedConcurrency(
    Array.from({ length: 16 }, (_, i) => i),
    4,
    async (item) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      completed.push(item);
      active--;
    },
  );
  assertEquals(completed.length, 16);
  assertEquals(peak, 4);
});

test("V2 resync reads locations in parallel with bounded concurrency on the activity lane", async () => {
  const root = await tempDir("v2-bounded-resync-");
  const locations = Array.from({ length: 12 }, (_, i) => ({
    directory: `/repo-${i}`,
  }));
  let inFlightLocationReads = 0;
  let peakLocationReads = 0;
  const phases: string[] = [];
  const lanes: string[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/debug/location") return Response.json(locations);
      if (path === "/api/shell") {
        return Response.json({
          location: { directory: url.searchParams.get("directory") ?? "/repo" },
          data: [],
        });
      }
      if (path === "/api/permission/request" || path === "/api/form") {
        inFlightLocationReads++;
        peakLocationReads = Math.max(peakLocationReads, inFlightLocationReads);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlightLocationReads--;
        return Response.json({
          location: { directory: url.searchParams.get("directory") ?? "/repo" },
          data: [],
        });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"server.connected","data":{}}\n\n',
                ),
              );
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = root + "/service.json", settings = cfg();
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const admission: Admission = {
    acquire({ lane }) {
      lanes.push(lane);
      return Promise.resolve({ release() {} });
    },
  };
  const host = hostedFixture(
    registration,
    { serviceFile, harness: settings.harness, messages: settings.messages },
    { admission },
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
    undefined,
    (phase) => phases.push(phase),
  );
  try {
    await host.core.start(
      {
        retainedSessions: [],
        connection() {},
        indexReset() {},
        indexRemove() {},
        content() {},
        invalidate() {},
        bootstrapComplete() {},
        indexUpsert() {},
      } as unknown as Parameters<typeof host.core.start>[0],
    );
    await waitFor(
      () => Promise.resolve(phases.includes("v2-generation-ready")),
      Boolean,
    );
    assert(
      peakLocationReads > 1 && peakLocationReads <= 16,
      `expected parallel bounded location reads, saw peak=${peakLocationReads}`,
    );
    assertEquals(
      lanes.every((lane) => lane === "activity"),
      true,
      `expected pre-ready resync reads on activity lane, saw ${
        JSON.stringify(lanes)
      }`,
    );
  } finally {
    await host.core.stop();
    await server.shutdown();
  }
});

test("V2 resync reads project seeds and non-active retained owners through the digest worker without main-thread DB opens or per-owner HTTP storms", async () => {
  const root = await tempDir("v2-worker-resync-");
  const dbPath = `${root}/opencode.db`;
  const statePath = `${root}/state`;
  await Deno.mkdir(statePath, { recursive: true });
  const writer = new DatabaseSync(dbPath);
  writer.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT);
    INSERT INTO project VALUES ('repo-a', '/repo-a');
    CREATE TABLE worktree(project_id TEXT, directory TEXT, strategy TEXT);
    INSERT INTO worktree VALUES ('repo-a', '/repo-a/wt-1', 'git');
    CREATE TABLE session_v2(
      id TEXT PRIMARY KEY,
      project_id TEXT,
      directory TEXT,
      parent_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      time_busy INTEGER,
      time_idle INTEGER,
      idle_outcome TEXT,
      title TEXT,
      path TEXT
    );
    CREATE TABLE session_message(
      id TEXT PRIMARY KEY,
      session_id TEXT,
      type TEXT,
      seq INTEGER,
      time_created INTEGER,
      data TEXT
    );
    CREATE TABLE session_part(
      message_id TEXT, session_id TEXT, ordinal INTEGER,
      type TEXT, call_id TEXT, data TEXT
    );
    CREATE TABLE credential(id TEXT PRIMARY KEY, value TEXT);
    INSERT INTO session_v2 VALUES
      ('ses_parent', 'repo-a', '/repo-a', NULL, 10, 100, 15, 100, 'succeeded', 'Parent', ''),
      ('ses_idle_1', 'repo-a', '/repo-a', 'ses_parent', 20, 110, 25, 110, 'succeeded', 'Idle 1', ''),
      ('ses_idle_2', 'repo-a', '/repo-a', NULL, 30, 120, 35, 120, 'succeeded', 'Idle 2', ''),
      ('ses_idle_3', 'repo-a', '/repo-a', NULL, 40, 130, 45, 130, 'succeeded', 'Idle 3', ''),
      ('ses_idle_4', 'repo-a', '/repo-a', NULL, 50, 140, 55, 140, 'succeeded', 'Idle 4', ''),
      ('ses_idle_5', 'repo-a', '/repo-a', NULL, 60, 150, 65, 150, 'succeeded', 'Idle 5', ''),
      ('ses_active', 'repo-a', '/repo-a', NULL, 70, 160, 75, NULL, NULL, 'Active', '');
    INSERT INTO session_message VALUES
      ('m_active', 'ses_active', 'user', 1, 165, '{}');
  `);
  const account = { email: "user@example.test" };
  const payload = btoa(JSON.stringify(account)).replace(/=+$/, "");
  writer.prepare("INSERT INTO credential VALUES (?, ?)").run(
    "browser",
    JSON.stringify({ type: "oauth", access: `fixture.${payload}.fixture` }),
  );
  writer.close();

  const httpSessionGets: string[] = [];
  const httpMessageLists: string[] = [];
  const phases: string[] = [];
  const live = {
    id: "live-model",
    providerID: "fixture-provider",
    variant: "high",
  };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") {
        return Response.json({ data: { ses_active: { started: 75 } } });
      }
      if (path === "/api/mcp") return Response.json({ data: [] });
      if (path === "/api/integration") {
        return Response.json({
          data: [{
            id: "fixture",
            name: "Fixture",
            methods: [],
            connections: [{
              type: "credential",
              method: "oauth",
              id: "browser",
              label: "Fixture",
            }],
          }],
        });
      }
      if (path === "/api/debug/location") {
        return Response.json([{ directory: "/repo-a" }]);
      }
      if (path === "/api/project") {
        return Response.json([{
          id: "repo-a",
          canonical: "/repo-a",
          name: "Repo A",
          time: { created: 1, updated: 100, active: 100 },
          sandboxes: [],
        }]);
      }
      if (
        path === "/api/shell" || path === "/api/permission/request" ||
        path === "/api/form"
      ) {
        return Response.json({
          location: {
            directory: url.searchParams.get("directory") ?? "/repo-a",
          },
          data: [],
        });
      }
      const msgMatch = /^\/api\/session\/([^/]+)\/message$/.exec(path);
      if (msgMatch) {
        httpMessageLists.push(msgMatch[1]);
        return Response.json({
          data: [{
            id: `m_${msgMatch[1]}`,
            type: "user",
            text: "hi",
            time: { created: 165 },
          }],
          cursor: {},
        });
      }
      const sesMatch = /^\/api\/session\/([^/]+)$/.exec(path);
      if (sesMatch) {
        httpSessionGets.push(sesMatch[1]);
        const id = sesMatch[1];
        return Response.json({
          data: {
            id,
            title: id === "ses_active" ? "Active" : id,
            projectID: "repo-a",
            location: { directory: "/repo-a" },
            model: live,
            time: {
              created: 70,
              updated: 160,
              busy: 75,
              ...(id === "ses_active" ? {} : { idle: 150 }),
            },
            ...(id === "ses_active" ? {} : { outcome: "succeeded" }),
            cost: 0,
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
        });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"server.connected","data":{}}\n\n',
                ),
              );
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = `${root}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const settings = cfg();
  const bridge = new DigestBridge({
    ...v2DigestBinding({
      serviceFile,
      db: dbPath,
      requestms: settings.harness.requestms,
      attachments: settings.attachments,
    }),
    statePath,
    policy: settings.digest,
    publish() {},
  });
  let mainThreadDbOpens = 0;
  let transcriptReader: "worker" | "unserved" | "unproven" = "worker";
  const transcriptCalls: ReaderReadInput[] = [];
  const transcriptSession = "ses_transcript";
  const transcriptID = `opcv2-${transcriptSession}`;
  const upserted = new Set<string>();
  const seedCounts = new Map<string, number>();
  const retainedSessions = [
    "opcv2-ses_idle_1",
    "opcv2-ses_idle_2",
    "opcv2-ses_idle_3",
    "opcv2-ses_idle_4",
    "opcv2-ses_idle_5",
    "opcv2-ses_active",
  ] as SessionID[];
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      nativeDbPath: dbPath,
      harness: settings.harness,
      messages: settings.messages,
      digest: settings.digest,
      reader(request, signal) {
        const input = request.input as
          | { sessionID?: string; input?: { sessionID?: string } }
          | undefined;
        if (
          request.member.startsWith("transcript.") &&
          (input?.sessionID ?? input?.input?.sessionID) === transcriptID
        ) {
          transcriptCalls.push(request);
          if (transcriptReader === "unserved") {
            return Promise.resolve({ served: false });
          }
          if (transcriptReader === "unproven") {
            return Promise.resolve({
              served: true,
              value: { native: false },
            });
          }
        }
        return bridge.readMember(request, signal);
      },
    },
    {
      digest: bridge,
      ownDigest: true,
      adapterStorage: () => bridge.adapterStorage,
      environment: {
        id: "test",
        epoch: 1,
        facets: {
          files: {
            local({ path }) {
              if (path === dbPath) mainThreadDbOpens++;
              return Promise.resolve({ path });
            },
            shared: () => Promise.resolve({}),
          },
        },
      },
    },
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
    undefined,
    (phase) => phases.push(phase),
  );
  try {
    await host.core.start(
      {
        retainedSessions,
        connection() {},
        indexReset() {},
        indexRemove() {},
        content() {},
        invalidate() {},
        bootstrapComplete() {},
        indexUpsert(entry: { id: string }) {
          upserted.add(entry.id);
        },
        projectSeeds(
          seeds: readonly { directory: string; sessionCount: number | null }[],
        ) {
          for (const seed of seeds) {
            if (seed.sessionCount !== null) {
              seedCounts.set(seed.directory, seed.sessionCount);
            }
          }
        },
      } as unknown as Parameters<typeof host.core.start>[0],
    );
    await waitFor(
      () => Promise.resolve(phases.includes("v2-generation-ready")),
      Boolean,
    );
    assertEquals(
      mainThreadDbOpens,
      0,
      "project seeds must use the digest worker DB handle, not open SQLite on the main thread",
    );
    assertEquals(
      httpSessionGets,
      ["ses_active"],
      "non-active retained owners must batch-hydrate from worker SQL, reserving HTTP for active sessions or DB misses",
    );
    assertEquals(
      httpMessageLists,
      ["ses_active"],
      "non-active retained owners must not issue per-session HTTP message.list calls",
    );
    for (const id of [...retainedSessions, "opcv2-ses_parent"]) {
      assert(upserted.has(id), `expected ${id} to be published by resync`);
    }
    assertEquals(seedCounts.get("/repo-a"), 7);

    // Give the explicit read its own session so background recovery for the
    // retained sessions cannot enter the read or HTTP assertions below.
    const transcriptWriter = new DatabaseSync(dbPath);
    try {
      transcriptWriter.exec(`
        INSERT INTO session_v2 VALUES
          ('ses_transcript', 'repo-a', '/repo-a', NULL, 70, 160, NULL, NULL, NULL, 'Transcript', '');
        INSERT INTO session_message VALUES
          ('m_ses_transcript', 'ses_transcript', 'user', 1, 165, '{}');
      `);
    } finally {
      transcriptWriter.close();
    }
    const { sequence, head, facts } = host.native.transcript.options;
    assert(sequence && head && facts);
    const { signal } = new AbortController();
    const messageID = `m_${transcriptSession}`;
    const key = { sessionID: transcriptID, messageID };
    const input = { sessionID: transcriptID, messages: [messageID] };
    assertEquals(await sequence(key, signal), 1);
    assertEquals(await head(key, signal), { id: messageID, seq: 1 });
    const native = await facts(input, signal, host.native.transcript.reader);
    assert(native.source.startsWith("sql:"));
    assertEquals(native.contexts[messageID].order, 1);
    assertEquals(native.contexts[messageID].model, live);
    const readTranscript = (ids: string[]) =>
      ids.filter((id) => id === transcriptSession);
    assertEquals(readTranscript(httpSessionGets), [transcriptSession]);
    assertEquals(readTranscript(httpMessageLists), []);
    assertEquals(transcriptCalls.splice(0).map(({ member }) => member), [
      "transcript.position",
      "transcript.head",
      "transcript.facts",
    ]);
    assertEquals(mainThreadDbOpens, 0);

    for (const fallback of ["unserved", "unproven"] as const) {
      transcriptReader = fallback;
      assertEquals(await sequence(key, signal), undefined);
      assertEquals(await head(key, signal), null);
      const api = await facts(input, signal, host.native.transcript.reader);
      assert(api.source.startsWith("api"));
      assertEquals(api.contexts[messageID].model, live);
      assertEquals(transcriptCalls.splice(0).map(({ member }) => member), [
        "transcript.position",
        "transcript.head",
        "transcript.facts",
      ]);
      assertEquals(mainThreadDbOpens, 0);
    }
    assertEquals(readTranscript(httpMessageLists), [
      transcriptSession,
      transcriptSession,
    ]);
    assertEquals(readTranscript(httpSessionGets), [
      transcriptSession,
      transcriptSession,
      transcriptSession,
    ]);

    const providers = host.capabilities.providers;
    assert(providers);
    const [integration] = await providers.list({});
    const [connection] = integration.connections;
    assert(connection.kind === "credential");
    assertEquals(connection.account, account);
  } finally {
    await host.core.stop();
    await server.shutdown();
  }
});

test("V2 catalogs and hydrate session reads use stream.readClient before v2-generation-ready", async () => {
  const root = await tempDir("v2-readclient-early-");
  const resyncStarted = Promise.withResolvers<void>();
  const releaseResync = Promise.withResolvers<void>();
  const phases: string[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/debug/location") {
        resyncStarted.resolve();
        await releaseResync.promise;
        return Response.json([]);
      }
      if (path === "/api/project") return Response.json([]);
      if (path === "/api/shell") return Response.json({ data: [] });
      if (path === "/api/agent") {
        return Response.json({
          data: [{
            id: "build",
            name: "Build",
            mode: "primary",
            description: "Build agent",
          }],
        });
      }
      if (path === "/api/command") {
        return Response.json({
          data: [{
            name: "review",
            description: "Review changes",
          }],
        });
      }
      if (path === "/api/skill") return Response.json({ data: [] });
      if (path === "/api/session/ses_early") {
        return Response.json({
          data: {
            id: "ses_early",
            title: "Early hydrate",
            projectID: "repo-a",
            location: { directory: "/repo-a" },
            time: { created: 10, updated: 20, idle: 20 },
            outcome: "succeeded",
            cost: 0,
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
        });
      }
      if (path === "/api/session/ses_early/message") {
        return Response.json({
          data: [{ id: "m1", type: "user", text: "hi", time: { created: 15 } }],
          cursor: {},
        });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"server.connected","data":{}}\n\n',
                ),
              );
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = `${root}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const settings = cfg();
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      digest: settings.digest,
      catalogs: settings.catalogs,
    },
    {},
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
    undefined,
    (phase) => phases.push(phase),
  );
  try {
    const starting = host.core.start(
      {
        retainedSessions: [],
        connection() {},
        indexReset() {},
        indexRemove() {},
        content() {},
        invalidate() {},
        bootstrapComplete() {},
        indexUpsert() {},
      } as unknown as Parameters<typeof host.core.start>[0],
    );
    await resyncStarted.promise;
    assertEquals(phases.includes("v2-generation-ready"), false);
    const { signal } = new AbortController();
    const hydrated = await host.native.sessions.get(
      { id: "opcv2-ses_early" as SessionID, purpose: "hydrate" },
      { signal },
    );
    assertEquals(hydrated.session.title, "Early hydrate");
    const agents = await host.native.catalogs!.agents.listAgents(
      "opcv2-ses_early",
      true,
      signal,
    );
    assertEquals(agents.map((a) => a.id), ["build"]);
    const commands = await host.native.catalogs!.listCommands(
      "opcv2-ses_early",
      signal,
    );
    assertEquals(commands.map((c) => c.name), ["review"]);
    assertEquals(phases.includes("v2-generation-ready"), false);
    releaseResync.resolve();
    await starting;
    await waitFor(
      () => Promise.resolve(phases.includes("v2-generation-ready")),
      Boolean,
    );
  } finally {
    releaseResync.resolve();
    await host.core.stop();
    await server.shutdown();
  }
});

test("V2 hosted catalogs reattach to the next endpoint and publish its colors", async () => {
  const root = await tempDir("v2-catalog-reattach-");
  const serviceFile = `${root}/service.json`;
  const location = { directory: root };
  const session = "ses_catalog";
  const id = `opcv2-${session}` as SessionID;
  const agent = "build";
  const version = "2.2.6";

  function endpoint(label: string, color: AgentColor, pid: number) {
    const password = `fixture-password-${label}`;
    const authorization = `Basic ${btoa(`opencode:${password}`)}`;
    const provider = `provider-${label}`;
    const model = {
      id: `model-${label}`,
      modelID: `model-${label}`,
      providerID: provider,
      name: `Model ${label}`,
      status: "active",
      enabled: true,
    };
    const catalogReads: string[] = [];
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (request) => {
        if (request.headers.get("authorization") !== authorization) {
          return new Response(null, { status: 401 });
        }
        const path = new URL(request.url).pathname;
        switch (path) {
          case "/api/info":
            return Response.json({ version, pid });
          case "/api/event":
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      'data: {"type":"server.connected","data":{}}\n\n',
                    ),
                  );
                  request.signal.addEventListener("abort", () => {
                    try {
                      controller.close();
                    } catch { /* closed */ }
                  }, { once: true });
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          case "/api/session/active":
            return Response.json({ data: {} });
          case "/api/debug/location":
          case "/api/project":
          case "/api/config":
            return Response.json([]);
          case "/api/mcp":
            return Response.json({ location, data: [] });
          case "/api/integration":
            catalogReads.push(path);
            return Response.json({
              location,
              data: [{
                id: provider,
                name: provider,
                methods: [],
                connections: [],
              }],
            });
          case "/api/agent":
            catalogReads.push(path);
            return Response.json({
              location,
              data: [{ id: agent, name: `Build ${label}`, mode: "all", color }],
            });
          case "/api/model":
            catalogReads.push(path);
            return Response.json({ location, data: [model] });
          case "/api/model/default":
            return Response.json({ location, data: model });
          case "/api/provider":
            return Response.json({
              location,
              data: [{ id: provider, name: provider, activation: "auto" }],
            });
          case `/api/session/${session}`:
            return Response.json({
              data: {
                id: session,
                projectID: "repo",
                title: "Catalog transcript",
                location,
                time: { created: 1, updated: 3, idle: 3 },
                outcome: "succeeded",
              },
            });
          case `/api/session/${session}/message`:
            return Response.json({
              data: [{
                id: "assistant",
                type: "assistant",
                agent,
                model: { providerID: provider, id: model.id },
                content: [],
                time: { created: 1, completed: 2 },
              }],
              cursor: {},
            });
          default:
            return new Response(null, { status: 404 });
        }
      },
    );
    return {
      server,
      service: {
        url: `http://127.0.0.1:${server.addr.port}`,
        password,
        version,
        pid,
      },
      provider,
      model: model.id,
      agentName: `Build ${label}`,
      color,
      catalogReads,
    };
  }

  const a = endpoint("a", "#aa1111", 42);
  const b = endpoint("b", "#11aa11", 43);
  const settings = cfg();
  const colors: Record<string, AgentColor>[] = [];
  const publication = testPublication(settings.messages);
  const initial: EnvironmentView = { id: "test", epoch: 1, facets: {} };
  let place: EnvironmentView | undefined = initial;
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      digest: settings.digest,
      catalogs: settings.catalogs,
    },
    { environment: () => place },
    publication,
  );

  async function assertCatalogs(current: typeof a) {
    const { providers, models, agents, catalogs } = host.capabilities;
    assert(providers && models && agents && catalogs);
    assertEquals(
      (await providers.list(location)).map(({ id }) => id),
      [current.provider],
    );
    const modelsResult = await models.listModels(id);
    assertEquals(modelsResult.default, {
      provider: current.provider,
      model: current.model,
    });
    assertEquals(
      modelsResult.providers.flatMap(({ models }) =>
        models.map(({ id }) => id)
      ),
      [current.model],
    );
    assertEquals(
      (await agents.listAgents(id, true)).map(({ name, color }) => ({
        name,
        color,
      })),
      [{ name: current.agentName, color: current.color }],
    );

    current.catalogReads.length = 0;
    await catalogs.refresh(root, undefined, ["models", "agents"]);
    assert(current.catalogReads.includes("/api/model"));
    assert(current.catalogReads.includes("/api/agent"));

    publication.subscriptions(id, 1);
    await host.core.listMessages(id, {});
    await waitFor(() => colors.length, Boolean);
    assertEquals(colors.splice(0), [{ [agent]: current.color }]);
  }

  try {
    assert(a.server.addr.port !== b.server.addr.port);
    await Deno.writeTextFile(serviceFile, JSON.stringify(a.service));
    await host.core.start({
      retainedSessions: [],
      connection() {},
      indexReset() {},
      indexRemove() {},
      content(sessionID, op) {
        if (sessionID === id && op.op === "agent.colors") {
          colors.push(op.colors);
        }
      },
      invalidate() {},
      bootstrapComplete() {},
      indexUpsert() {},
    });
    await assertCatalogs(a);

    place = undefined;
    await host.placeChanged();
    const previousReads = [...a.catalogReads];
    await Deno.writeTextFile(serviceFile, JSON.stringify(b.service));
    place = { ...initial, epoch: 2 };
    await host.placeChanged();
    await assertCatalogs(b);
    assertEquals(a.catalogReads, previousReads);
  } finally {
    try {
      await host.core.stop();
    } finally {
      await Promise.all([a.server.shutdown(), b.server.shutdown()]);
    }
  }
});

Deno.test("hydrateResyncOwners uses one batched worker read for idle owners and HTTP only for active sessions or DB misses", async () => {
  let workerCalls = 0;
  const liveCalls: string[] = [];
  const makeFacts = (id: string, parentID?: string) => ({
    id,
    projectID: "p",
    location: { directory: "/repo" },
    title: id,
    ...(parentID ? { parentID } : {}),
    time: { created: 1, updated: 2, idle: 2 },
    activity: 2,
    outcome: "succeeded" as const,
  });
  const result = await hydrateResyncOwners({
    initialOwners: ["ses_idle", "ses_active", "ses_miss"],
    active: { ses_active: { started: 3 } },
    readWorkerFacts(encodedIDs) {
      workerCalls++;
      assertEquals(encodedIDs, [
        "opcv2-ses_idle",
        "opcv2-ses_active",
        "opcv2-ses_miss",
      ]);
      return Promise.resolve({
        native: true,
        items: [
          makeFacts("ses_idle", "ses_parent"),
          makeFacts("ses_parent"),
          makeFacts("ses_active"),
        ],
      });
    },
    readCached: () => Promise.resolve(undefined),
    readLive(nativeID) {
      liveCalls.push(nativeID);
      return Promise.resolve(makeFacts(nativeID));
    },
    signal: new AbortController().signal,
    diagnostic(error) {
      throw error;
    },
  });
  assertEquals(workerCalls, 1);
  assertEquals(liveCalls.sort(), ["ses_active", "ses_miss"]);
  assertEquals(
    result.map((row) => row.id).sort(),
    ["ses_active", "ses_idle", "ses_miss", "ses_parent"],
  );
});

test("V2 inventory resync ignores mid-flight routine session SSE events and coalesces genuine structural invalidations", async () => {
  const root = await tempDir("v2-inventory-livelock-");
  const phases: string[] = [];
  let locationReads = 0;
  let holdSecondRead = false;
  const secondReadStarted = Promise.withResolvers<void>();
  const releaseSecondRead = Promise.withResolvers<void>();
  let holdThirdRead = false;
  const thirdReadStarted = Promise.withResolvers<void>();
  const releaseThirdRead = Promise.withResolvers<void>();
  let pushEvent!: (
    event: { type: string; data: Record<string, unknown> },
  ) => void;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/debug/location") {
        locationReads++;
        if (locationReads === 2 && holdSecondRead) {
          secondReadStarted.resolve();
          await releaseSecondRead.promise;
        } else if (locationReads === 3 && holdThirdRead) {
          thirdReadStarted.resolve();
          await releaseThirdRead.promise;
        }
        return Response.json([{ directory: "/repo" }]);
      }
      if (path === "/api/project") return Response.json([]);
      if (
        path === "/api/shell" || path === "/api/permission/request" ||
        path === "/api/form"
      ) {
        return Response.json({
          location: { directory: url.searchParams.get("directory") ?? "/repo" },
          data: [],
        });
      }
      const sesMatch = /^\/api\/session\/([^/]+)$/.exec(path);
      if (sesMatch) {
        return Response.json({
          data: {
            id: sesMatch[1],
            title: sesMatch[1],
            projectID: "repo",
            location: { directory: "/repo" },
            time: { created: 10, updated: 20, idle: 20 },
            outcome: "succeeded",
            cost: 0,
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
        });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              const enc = new TextEncoder();
              pushEvent = (event) => {
                controller.enqueue(
                  enc.encode(`data: ${JSON.stringify(event)}\n\n`),
                );
              };
              pushEvent({ type: "server.connected", data: {} });
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = `${root}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const settings = cfg();
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      digest: settings.digest,
    },
    {},
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
    undefined,
    (phase) => phases.push(phase),
  );
  try {
    await host.core.start(
      {
        retainedSessions: [],
        connection() {},
        indexReset() {},
        indexRemove() {},
        content() {},
        invalidate() {},
        bootstrapComplete() {},
        indexUpsert() {},
      } as unknown as Parameters<typeof host.core.start>[0],
    );
    await waitFor(
      () => Promise.resolve(phases.includes("v2-generation-ready")),
      Boolean,
    );
    assertEquals(locationReads, 1);

    // 1. Trigger an "inventory" resync and emit routine session SSE events mid-flight.
    holdSecondRead = true;
    pushEvent({ type: "worktree.updated", data: {} });
    await secondReadStarted.promise;
    pushEvent({
      type: "session.execution.started",
      data: { sessionID: "ses_live" },
    });
    pushEvent({
      type: "session.metadata.updated",
      data: { sessionID: "ses_live" },
    });
    pushEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_live" },
    });
    releaseSecondRead.resolve();
    await waitFor(
      () =>
        Promise.resolve(
          phases.filter((p) => p === "v2-inventory-idle").length,
        ),
      (count) => count === 1,
    );
    // Give EventRefresh a turn to prove no extra "inventory" resync was queued.
    await new Promise((resolve) => setTimeout(resolve, 40));
    assertEquals(
      locationReads,
      2,
      "routine session SSE events mid-resync must not re-queue inventory",
    );

    // 2. Genuine structural invalidations mid-resync commit the active resync
    // and coalesce into at most one trailing refresh without spinning.
    holdThirdRead = true;
    pushEvent({ type: "worktree.updated", data: {} });
    await thirdReadStarted.promise;
    pushEvent({ type: "worktree.resolved", data: {} });
    pushEvent({ type: "location.shutdown", data: {} });
    releaseThirdRead.resolve();
    await waitFor(
      () =>
        Promise.resolve(
          phases.filter((p) => p === "v2-inventory-idle").length,
        ),
      (count) => count === 3,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    assertEquals(
      locationReads,
      4,
      "multiple mid-resync structural events must coalesce into one trailing refresh",
    );
  } finally {
    releaseSecondRead.resolve();
    releaseThirdRead.resolve();
    await host.core.stop();
    await server.shutdown();
  }
});

test("V2 projects.seeds deduplicates per-repo inventory on the wire and shares immutable references on unpack", async () => {
  const root = await tempDir("v2-seeds-dedup-");
  const dbPath = `${root}/opencode.db`;
  const statePath = `${root}/state`;
  await Deno.mkdir(statePath, { recursive: true });
  const writer = new DatabaseSync(dbPath);
  writer.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT);
    INSERT INTO project VALUES ('repo-shared', '/repo-shared');
    CREATE TABLE worktree(project_id TEXT, directory TEXT, strategy TEXT);
    INSERT INTO worktree VALUES
      ('repo-shared', '/repo-shared/wt-1', 'git'),
      ('repo-shared', '/repo-shared/wt-2', 'git'),
      ('repo-shared', '/repo-shared/wt-3', 'git');
    CREATE TABLE session_v2(
      id TEXT PRIMARY KEY,
      project_id TEXT,
      directory TEXT,
      parent_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      time_busy INTEGER,
      time_idle INTEGER,
      idle_outcome TEXT,
      title TEXT,
      path TEXT
    );
    CREATE TABLE session_message(
      id TEXT PRIMARY KEY,
      session_id TEXT,
      type TEXT,
      seq INTEGER,
      time_created INTEGER,
      data TEXT
    );
    INSERT INTO session_v2 VALUES
      ('s1', 'repo-shared', '/repo-shared', NULL, 10, 100, 15, 100, 'succeeded', 'S1', ''),
      ('s2', 'repo-shared', '/repo-shared/wt-1', NULL, 20, 110, 25, 110, 'succeeded', 'S2', ''),
      ('s3', 'repo-shared', '/repo-shared/wt-2', NULL, 30, 120, 35, 120, 'succeeded', 'S3', ''),
      ('s4', 'repo-shared', '/repo-shared/wt-3', NULL, 40, 130, 45, 130, 'succeeded', 'S4', '');
  `);
  writer.close();

  const phases: string[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/debug/location") {
        return Response.json([{ directory: "/repo-shared" }]);
      }
      if (path === "/api/project") {
        return Response.json([{
          id: "repo-shared",
          canonical: "/repo-shared",
          name: "Shared",
          time: { created: 1, updated: 100, active: 100 },
          sandboxes: [],
        }]);
      }
      if (
        path === "/api/shell" || path === "/api/permission/request" ||
        path === "/api/form"
      ) {
        return Response.json({
          location: { directory: "/repo-shared" },
          data: [],
        });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"server.connected","data":{}}\n\n',
                ),
              );
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = `${root}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const settings = cfg();
  const bridge = new DigestBridge({
    ...v2DigestBinding({
      serviceFile,
      db: dbPath,
      requestms: settings.harness.requestms,
      attachments: settings.attachments,
    }),
    statePath,
    policy: settings.digest,
    publish() {},
  });
  const reportedInventories: unknown[] = [];
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      nativeDbPath: dbPath,
      harness: settings.harness,
      messages: settings.messages,
      digest: settings.digest,
      reader: bridge.readMember.bind(bridge),
    },
    {
      digest: bridge,
      ownDigest: true,
      adapterStorage: () => bridge.adapterStorage,
    },
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
    undefined,
    (phase) => phases.push(phase),
  );
  try {
    await host.core.start(
      {
        retainedSessions: [],
        connection() {},
        indexReset() {},
        indexRemove() {},
        content() {},
        invalidate() {},
        bootstrapComplete() {},
        indexUpsert() {},
        projectSeeds(
          seeds: readonly {
            directory: string;
            identities?: readonly { repoID: string; inventory?: unknown }[];
          }[],
        ) {
          for (const seed of seeds) {
            for (const identity of seed.identities ?? []) {
              if (identity.repoID === "repo-shared" && identity.inventory) {
                reportedInventories.push(identity.inventory);
              }
            }
          }
        },
      } as unknown as Parameters<typeof host.core.start>[0],
    );
    await waitFor(
      () => Promise.resolve(phases.includes("v2-generation-ready")),
      Boolean,
    );
    // 1. Wire payload from DigestBridge deduplicates inventory once per repoID.
    const wire = await bridge.readMember(
      { member: "projects.seeds", input: {} },
      new AbortController().signal,
    );
    assert(wire.served);
    const payload = wire.value as {
      inventories?: Record<string, unknown[]>;
      directories: {
        identity?: {
          repoID: string;
          inventory?: unknown;
          inventoryRef?: string;
        }[];
      }[];
    };
    assert(
      payload.inventories && Array.isArray(payload.inventories["repo-shared"]),
      "wire payload must carry deduplicated per-repo inventories table",
    );
    assertEquals(payload.inventories["repo-shared"].length, 3);
    for (const dir of payload.directories) {
      for (const id of dir.identity ?? []) {
        if (id.repoID === "repo-shared") {
          assertEquals(
            id.inventory,
            undefined,
            "wire identity must not inline duplicated inventory array per directory",
          );
          assertEquals(id.inventoryRef, "repo-shared");
        }
      }
    }
    // 2. Downstream seeds share one identical array reference across all directories.
    assert(
      reportedInventories.length >= 4,
      `expected >=4 repo-shared directories, got ${reportedInventories.length}`,
    );
    for (const inv of reportedInventories.slice(1)) {
      assert(
        inv === reportedInventories[0],
        "unpacked repo inventories must keep pointer equality across directories",
      );
    }
  } finally {
    await host.core.stop();
    await server.shutdown();
  }
});

test("V2 atomic resync reconciles #running/#shells before #activityCurrent and preserves live SSE transitions across startup chunks", async () => {
  const root = await tempDir("v2-atomic-resync-");
  let pushEvent!: (
    event: { type: string; data: Record<string, unknown> },
  ) => void;
  const phases: string[] = [];
  const upserts = new Map<
    string,
    { status: string; retry?: unknown; authority?: string }
  >();
  // Create 3 sessions so publishrows: 1 yields between chunks!
  const sessionIDs = ["ses_a", "ses_b", "ses_c"];
  let injectedDuringChunks = false;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") {
        // ses_a and ses_b active at resync snapshot time; after live SSE events
        // during startup chunks, ses_b is idle and ses_c is active.
        return Response.json({
          data: injectedDuringChunks
            ? { ses_a: { started: 10 }, ses_c: { started: 25 } }
            : { ses_a: { started: 10 }, ses_b: { started: 10 } },
        });
      }
      if (path === "/api/debug/location") {
        return Response.json([{ directory: "/repo" }]);
      }
      if (
        path === "/api/shell" || path === "/api/permission/request" ||
        path === "/api/form"
      ) {
        return Response.json({ location: { directory: "/repo" }, data: [] });
      }
      if (path === "/api/project") return Response.json([]);
      const match = /^\/api\/session\/([^/]+)$/.exec(path);
      if (match && sessionIDs.includes(match[1])) {
        const busyTime = match[1] === "ses_c" && injectedDuringChunks ? 25 : 10;
        const updatedTime = match[1] === "ses_c" && injectedDuringChunks
          ? 25
          : 20;
        return Response.json({
          data: {
            id: match[1],
            title: match[1],
            projectID: "repo",
            location: { directory: "/repo" },
            time: {
              created: 1,
              busy: busyTime,
              idle: 20,
              updated: updatedTime,
            },
            outcome: "succeeded",
            cost: 0,
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
        });
      }
      if (path.endsWith("/message")) {
        return Response.json({ data: [], cursor: {} });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              const enc = new TextEncoder();
              pushEvent = (event) => {
                controller.enqueue(
                  enc.encode(`data: ${JSON.stringify(event)}\n\n`),
                );
              };
              pushEvent({ type: "server.connected", data: {} });
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = `${root}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const settings = cfg();
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      digest: { ...settings.digest, publishrows: 1 },
    },
    {},
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
    undefined,
    (phase) => phases.push(phase),
  );
  try {
    await host.core.start(
      {
        retainedSessions: [
          "opcv2-ses_a" as SessionID,
          "opcv2-ses_b" as SessionID,
          "opcv2-ses_c" as SessionID,
        ],
        connection() {},
        indexReset() {},
        indexRemove() {},
        content() {},
        invalidate() {},
        bootstrapComplete() {},
        indexUpsert(row: {
          id: string;
          status: string;
          retry?: unknown;
          activityAuthority?: string;
        }) {
          upserts.set(row.id, {
            status: row.status,
            retry: row.retry,
            authority: row.activityAuthority,
          });
          // As soon as the first startup chunk publishes, emit live SSE transitions
          // for ses_b (finished) and ses_c (started) BEFORE subsequent chunks run.
          if (!injectedDuringChunks) {
            injectedDuringChunks = true;
            pushEvent({
              type: "session.execution.succeeded",
              data: { sessionID: "ses_b" },
            });
            pushEvent({
              type: "session.execution.started",
              data: { sessionID: "ses_c" },
            });
          }
        },
      } as unknown as Parameters<typeof host.core.start>[0],
    );
    await waitFor(
      () => Promise.resolve(phases.includes("v2-generation-ready")),
      Boolean,
    );
    await waitFor(
      () =>
        upserts.get("opcv2-ses_b")?.status === "idle" &&
        upserts.get("opcv2-ses_c")?.status === "busy",
      Boolean,
    );
    assertEquals(upserts.get("opcv2-ses_a")?.status, "busy");
    assertEquals(upserts.get("opcv2-ses_b")?.status, "idle");
    assertEquals(upserts.get("opcv2-ses_c")?.status, "busy");
    assertEquals(upserts.get("opcv2-ses_b")?.retry, undefined);
  } finally {
    await host.core.stop();
    await server.shutdown();
  }
});
