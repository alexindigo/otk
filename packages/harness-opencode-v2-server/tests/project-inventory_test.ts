// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  nativeProjectMetadata,
  V2ProjectInventory,
} from "../project-presentation.ts";
import { OpencodeV2ServerAdapter } from "../adapter.ts";
import {
  testPublication,
  withTestReports,
} from "../../../tests/support/transcript-publication.ts";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";

Deno.test("OC2I8 V2 refreshes inventory for changed or unknown project fingerprints, not presentation updates", function testProjectInventoryRefresh() {
  const inventory = new V2ProjectInventory();
  const observed = nativeProjectMetadata({
    id: "repo",
    canonical: "/repo",
    sandboxes: ["/leaf"],
    time: { updated: 10 },
  })!;
  const renamed = {
    ...observed,
    updated: 20,
    presentation: { id: "repo", name: "Renamed" },
  };
  const moved = nativeProjectMetadata({
    id: "repo",
    canonical: "/moved",
    sandboxes: ["/leaf"],
    time: { updated: 10 },
  })!;

  assertEquals(inventory.needsRefresh(observed), true);
  inventory.observe([{ id: "repo", topology: observed.topology }]);
  assertEquals(inventory.needsRefresh(renamed), false);
  assertEquals(inventory.needsRefresh(moved), true);
  assertEquals(
    inventory.needsRefresh(moved),
    true,
    "an event is not inventory",
  );
  assertEquals(inventory.needsRefresh(undefined), true);
});

Deno.test("OC2I8 V2 replaces full inventory fingerprints and retains unrelated scoped observations", function testProjectInventoryScope() {
  const inventory = new V2ProjectInventory();
  const a = { presentation: { id: "a" }, updated: 1, topology: "a" };
  const b = { presentation: { id: "b" }, updated: 1, topology: "b" };
  const moved = { ...a, topology: "moved" };
  inventory.observe([{ id: "a", topology: a.topology }, {
    id: "b",
    topology: b.topology,
  }]);
  inventory.observe([{ id: "a", topology: moved.topology }], "/moved");
  assertEquals(inventory.needsRefresh(moved), false);
  assertEquals(inventory.needsRefresh(b), false);
  inventory.observe([{ id: "a" }], "/moved");
  assertEquals(inventory.needsRefresh(moved), true);
  assertEquals(inventory.needsRefresh(b), false);
  inventory.observe([{ id: "a", topology: moved.topology }]);
  assertEquals(inventory.needsRefresh(b), true);
  inventory.clear();
  assertEquals(inventory.needsRefresh(moved), true);
});

test("project.updated triggers one scoped directory refresh instead of full resync and converges on multi-owner directories", async () => {
  const root = await tempDir("v2-project-updated-");
  const projectCalls: Array<string | undefined> = [];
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
  const serviceFile = root + "/service.json", settings = cfg();
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const dirHashMeta = nativeProjectMetadata({
    id: "dir_hash_x",
    canonical: "/shared",
    sandboxes: [],
    time: { updated: 10 },
  })!;
  const digest = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    projects: (
      _generation: number,
      _signal: AbortSignal,
      _publish?: unknown,
      directory?: string,
    ) => {
      projectCalls.push(directory);
      return Promise.resolve({
        projects: [{
          directory: "/shared",
          identities: [{
            source: "opencode-v2:fixture",
            repoID: "git_owner",
            canonicalRoot: "/shared",
          }],
          observedProjects: directory === "/shared"
            ? [{
              id: "dir_hash_x",
              topology: dirHashMeta.topology,
            }]
            : undefined,
          hasSessions: true,
          sessionCount: 5,
          lastActivity: 10,
          authority: "current" as const,
        }],
      });
    },
    catalog: () => Promise.reject(new Error("Unexpected catalog")),
    read: () => Promise.resolve([]),
    detail: () => Promise.reject(new Error("Unexpected detail")),
    transcriptMetadata: () => Promise.reject(new Error("Unexpected metadata")),
    observe() {},
    scope() {},
    release() {},
    deleted: () => Promise.resolve(),
    deleteIntent: () => Promise.resolve(),
  } as unknown as ConstructorParameters<typeof OpencodeV2ServerAdapter>[5];
  let ready = false;
  const adapter = withTestReports(
    OpencodeV2ServerAdapter,
    { serviceFile, harness: settings.harness, messages: settings.messages },
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
    digest,
    undefined,
    (phase) => {
      if (phase === "v2-generation-ready") ready = true;
    },
  );
  try {
    await adapter.core.start(
      {
        retainedSessions: [],
        connection() {},
        indexReset() {},
        indexRemove() {},
        content() {},
        invalidate() {},
        bootstrapComplete() {},
        indexUpsert() {},
      } as unknown as Parameters<typeof adapter.core.start>[0],
    );
    await waitFor(() => Promise.resolve(ready), Boolean);
    const initialActive = activeCalls;
    const initialLocations = locationCalls;
    assertEquals(projectCalls, [undefined]);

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
      () => Promise.resolve(projectCalls.length),
      (count) => count >= 2,
    );
    // Allow any duplicate full resync or recoverProject to settle if present.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assertEquals(
      projectCalls,
      [undefined, "/shared"],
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
    assertEquals(projectCalls, [undefined, "/shared"]);
  } finally {
    await adapter.core.stop();
    await server.shutdown();
  }
});
