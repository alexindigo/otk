// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { IndexStore } from "../../../core/index/store.ts";
import { cfg } from "../../../tests/support/config.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import {
  bounded,
  resources,
  tempDir,
  test,
} from "../../../tests/support/resources.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import type { OpenCodeClient, V2Client } from "../client.ts";
import { readLocalProjects } from "../local-projects.ts";
import { V2ProjectSeeds } from "../project-seeds.ts";
import { registration } from "../registration.ts";
import type { V2Event } from "../stream.ts";

Deno.test("mapped project reads acquire bounded permits and retain exact directory population", async function readProjectScope() {
  const root = await Deno.makeTempDir({ prefix: "project-scope-" });
  const path = `${root}/native.db`;
  const writer = new DatabaseSync(path);
  try {
    writer.exec(`
      CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT);
      INSERT INTO project VALUES ('repo', '/checkout');
      CREATE TABLE worktree(project_id TEXT, directory TEXT, strategy TEXT);
      CREATE TABLE session_v2(id TEXT, project_id TEXT, directory TEXT, parent_id TEXT,
        time_created INTEGER, time_updated INTEGER, path TEXT);
      INSERT INTO session_v2 VALUES ('one','repo','/checkout/nested',NULL,1,2,'nested');
      INSERT INTO session_v2 VALUES ('two','repo','/checkout/other',NULL,1,3,'other');
    `);
    const { signal } = new AbortController();
    const inventory = {
      project: {
        list: () =>
          Promise.resolve([{
            id: "repo",
            canonical: "/checkout",
            time: { created: 1, updated: 1, active: 1 },
            sandboxes: [],
          }]),
      },
    } as unknown as OpenCodeClient;
    const client = {
      signal,
      read: <T>(read: (api: OpenCodeClient) => Promise<T>) => read(inventory),
    } as unknown as V2Client;
    const lanes: string[] = [];
    let released = 0;
    const owner = new V2ProjectSeeds();
    const scope = "/checkout/nested";
    const read = () =>
      readLocalProjects(
        owner,
        client,
        "/native/opencode.db",
        {
          path: "/native/opencode.db",
          files: {
            local(input) {
              assertEquals(input.path, "/native/opencode.db");
              return Promise.resolve({ path });
            },
            shared() {
              throw new Error("Unexpected shared mapping");
            },
          },
          admission: {
            acquire(input) {
              lanes.push(input.lane);
              return Promise.resolve({
                release() {
                  released++;
                },
              });
            },
          },
        },
        signal,
        1,
        (error) => {
          throw error;
        },
        scope,
      );
    const populated = await read();
    assertEquals(
      populated.directories.map((
        { directory, sessions },
      ) => [directory, sessions]),
      [[scope, 1]],
    );
    writer.exec("DELETE FROM session_v2 WHERE id='one'");
    const empty = await read();
    assertEquals(
      empty.directories.map((
        { directory, sessions, populationUnknown },
      ) => [directory, sessions, populationUnknown]),
      [[scope, 0, undefined]],
    );
    assertEquals(lanes.length, released);
    assertEquals([...new Set(lanes)], ["background"]);
  } finally {
    writer.close();
    await Deno.remove(root, { recursive: true });
  }
});

test("deployments without nativeDbPath read and refresh projects from the native API", async function apiOnlyProjects() {
  const root = await tempDir("v2-api-only-projects-");
  const encoder = new TextEncoder();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const projects: { id: string; canonical: string; name: string }[] = [
    { id: "repo-a", canonical: "/checkout-a", name: "Repo A" },
  ];
  let projectCalls = 0;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    function respond(request) {
      const { pathname: path } = new URL(request.url);
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/debug/location") return Response.json([]);
      if (path === "/api/shell") return Response.json({ data: [] });
      if (path === "/api/project") {
        projectCalls++;
        return Response.json(projects);
      }
      if (path.startsWith("/api/project/") && path.endsWith("/worktree")) {
        return Response.json([]);
      }
      if (path === "/api/session/ses_new") {
        return Response.json({
          data: {
            id: "ses_new",
            title: "New",
            projectID: "repo-b",
            location: { directory: "/checkout-b" },
            time: { created: 10, updated: 20 },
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
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              controller.enqueue(
                encoder.encode(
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
  resources().defer("api-only projects server", () => server.shutdown());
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
  const index = new IndexStore();
  const { core, native: adapter } = hostedFixture(
    registration,
    { serviceFile, harness: settings.harness, messages: settings.messages },
    {},
    testPublication(settings.messages),
  );
  const connected = Promise.withResolvers<void>();
  await core.start({
    index,
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexReset() {},
    indexUpsert: (entry) => index.upsertMetadata(entry),
    indexRemove: (id) => index.remove(id),
    content() {},
    invalidate() {},
    bootstrapComplete() {},
  });
  resources().defer("api-only projects adapter", () => core.stop());
  await bounded("connected", connected.promise);

  const initial = await adapter.readProjects(new AbortController().signal);
  assertEquals(
    initial.projects.map(({ id, name }) => [id, name]),
    [["repo-a", "Repo A"]],
  );
  assertEquals(
    initial.directories.map(({ directory, populationUnknown }) => [
      directory,
      populationUnknown,
    ]),
    [["/checkout-a", true]],
  );

  const callsBeforeRefresh = projectCalls;
  projects.push({ id: "repo-b", canonical: "/checkout-b", name: "Repo B" });
  const created: V2Event = {
    type: "session.created",
    created: 20,
    data: { sessionID: "ses_new" },
  };
  stream.enqueue(encoder.encode(`data: ${JSON.stringify(created)}\n\n`));
  const deadline = Date.now() + 5000;
  while (projectCalls <= callsBeforeRefresh && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assertEquals(projectCalls > callsBeforeRefresh, true);
});
