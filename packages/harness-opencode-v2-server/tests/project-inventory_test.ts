// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  nativeProjectMetadata,
  V2ProjectInventory,
} from "../project-presentation.ts";
import { registration } from "../registration.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";

Deno.test("OC2I8 V2 refreshes inventory for changed or unknown project fingerprints, not presentation updates", function testProjectInventoryRefresh() {
  const inventory = new V2ProjectInventory();
  const initial = nativeProjectMetadata({
    id: "proj_1",
    name: "Repo",
    canonical: "/repo",
    sandboxes: ["/wt-b", "/wt-a"],
    time: { updated: 10 },
  })!;
  inventory.observe([{ id: "proj_1", topology: initial.topology }]);

  assertEquals(
    inventory.needsRefresh(
      nativeProjectMetadata({
        id: "proj_1",
        name: "Renamed",
        icon: { color: "#123456" },
        canonical: "/repo",
        sandboxes: ["/wt-a", "/wt-b"],
        time: { updated: 20 },
      }),
    ),
    false,
  );
  assertEquals(
    inventory.needsRefresh(
      nativeProjectMetadata({
        id: "proj_1",
        name: "Renamed",
        canonical: "/repo",
        sandboxes: ["/wt-a"],
        time: { updated: 30 },
      }),
    ),
    true,
  );
  assertEquals(
    inventory.needsRefresh(
      nativeProjectMetadata({
        id: "proj_unknown",
        canonical: "/other",
        sandboxes: [],
        time: { updated: 40 },
      }),
    ),
    true,
  );
  assertEquals(inventory.needsRefresh(undefined), true);
});

Deno.test("OC2I8 V2 replaces full inventory fingerprints and retains unrelated scoped ones", function testProjectInventoryScope() {
  const inventory = new V2ProjectInventory();
  const first = nativeProjectMetadata({
    id: "proj_1",
    canonical: "/one",
    sandboxes: [],
    time: { updated: 10 },
  })!;
  const second = nativeProjectMetadata({
    id: "proj_2",
    canonical: "/two",
    sandboxes: [],
    time: { updated: 10 },
  })!;
  inventory.observe([
    { id: "proj_1", topology: first.topology },
    { id: "proj_2", topology: second.topology },
  ]);
  const moved = nativeProjectMetadata({
    id: "proj_1",
    canonical: "/one",
    sandboxes: ["/one-wt"],
    time: { updated: 20 },
  })!;
  inventory.observe([{ id: "proj_1", topology: moved.topology }], "/one");
  assertEquals(inventory.needsRefresh(moved), false);
  assertEquals(inventory.needsRefresh(second), false);
  inventory.observe([{ id: "proj_1", topology: moved.topology }]);
  assertEquals(inventory.needsRefresh(second), true);
  inventory.clear();
  assertEquals(inventory.needsRefresh(moved), true);
});

test("project.updated triggers one scoped directory refresh instead of full resync and converges on multi-owner directories", async () => {
  const root = await tempDir("v2-project-updated-");
  const nativeDbPath = root + "/native.db";
  const db = new DatabaseSync(nativeDbPath);
  db.exec(`
    CREATE TABLE project(id TEXT PRIMARY KEY,worktree TEXT);
    CREATE TABLE worktree(project_id TEXT,directory TEXT,strategy TEXT);
    CREATE TABLE session_v2(
      id TEXT PRIMARY KEY,
      project_id TEXT,
      directory TEXT,
      parent_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      path TEXT
    );
    INSERT INTO project VALUES ('git_owner','/shared'),('dir_hash_x','/shared');
    INSERT INTO session_v2 VALUES
      ('ses_1','git_owner','/shared',NULL,1,10,''),
      ('ses_2','dir_hash_x','/shared',NULL,2,10,'');
  `);
  db.close();
  let projectListCalls = 0;
  let activeCalls = 0;
  let locationCalls = 0;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const encoder = new TextEncoder();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/project") {
        projectListCalls++;
        return Response.json([
          {
            id: "git_owner",
            canonical: "/shared",
            sandboxes: [],
            time: { updated: 10 },
          },
          ...(projectListCalls >= 2
            ? [{
              id: "dir_hash_x",
              canonical: "/shared",
              sandboxes: [],
              time: { updated: 20 },
            }]
            : []),
        ]);
      }
      if (path === "/api/session/active") {
        activeCalls++;
        return Response.json({ data: {} });
      }
      if (path === "/api/debug/location") {
        locationCalls++;
        return Response.json([]);
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              streamController = controller;
              controller.enqueue(
                encoder.encode(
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
  let ready = false;
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      nativeDbPath,
      harness: settings.harness,
      messages: settings.messages,
    },
    { nativeDbPath },
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
    undefined,
    (phase) => {
      if (phase === "v2-generation-ready") ready = true;
    },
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
    await waitFor(() => Promise.resolve(ready), Boolean);
    const initialActive = activeCalls;
    const initialLocations = locationCalls;
    assertEquals(projectListCalls, 1);

    // First project.updated for a newly resolved placeholder project sharing /shared.
    const updateEvent = {
      type: "project.updated",
      data: {
        id: "dir_hash_x",
        canonical: "/shared",
        sandboxes: [],
        time: { updated: 20 },
      },
    };
    streamController!.enqueue(
      encoder.encode(`data: ${JSON.stringify(updateEvent)}\n\n`),
    );
    await waitFor(
      () => Promise.resolve(projectListCalls),
      (count) => count >= 2,
    );
    // Allow any duplicate full resync or recoverProject to settle if present.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assertEquals(
      projectListCalls,
      2,
      "project.updated must run a single scoped directory refresh, never an unscoped pair",
    );
    assertEquals(
      activeCalls,
      initialActive,
      "project.updated must not trigger a full #resync()",
    );
    assertEquals(locationCalls, initialLocations);

    // Repeating the same project.updated must converge to 0 additional refreshes.
    streamController!.enqueue(
      encoder.encode(`data: ${JSON.stringify(updateEvent)}\n\n`),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assertEquals(projectListCalls, 2);
  } finally {
    await host.core.stop();
    await server.shutdown();
  }
});
