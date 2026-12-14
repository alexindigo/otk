// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { OpencodeV2ServerAdapter } from "../adapter.ts";
import { runBoundedConcurrency } from "../startup-chunks.ts";
import {
  testPublication,
  withTestReports,
} from "../../../tests/support/transcript-publication.ts";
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

test("V2 resync reads locations in parallel with bounded concurrency on the activity lane and calls digest.projects once", async () => {
  const root = await tempDir("v2-bounded-resync-");
  const locations = Array.from({ length: 12 }, (_, i) => ({
    directory: `/repo-${i}`,
  }));
  let inFlightLocationReads = 0;
  let peakLocationReads = 0;
  const phases: string[] = [];
  const lanes: string[] = [];
  let projectsCalls = 0;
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
  const digest = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    projects: () => {
      projectsCalls++;
      return Promise.resolve({ projects: [] });
    },
    admission(_signal: AbortSignal, lane: string) {
      lanes.push(lane);
      return Promise.resolve(() => {});
    },
    catalog: () => Promise.reject(new Error("Unexpected catalog")),
    read(kind: string) {
      if (kind === "supervision.terminals") return Promise.resolve([]);
      return Promise.resolve([]);
    },
    detail: () => Promise.reject(new Error("Unexpected detail")),
    transcriptMetadata: () => Promise.reject(new Error("Unexpected metadata")),
    observe() {},
    scope() {},
    release() {},
    deleted: () => Promise.resolve(),
    deleteIntent: () => Promise.resolve(),
  } as unknown as ConstructorParameters<typeof OpencodeV2ServerAdapter>[5];

  const adapter = withTestReports(
    OpencodeV2ServerAdapter,
    { serviceFile, harness: settings.harness, messages: settings.messages },
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
    digest,
    undefined,
    (phase) => phases.push(phase),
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
    await waitFor(
      () => Promise.resolve(phases.includes("v2-generation-ready")),
      Boolean,
    );
    assert(
      peakLocationReads > 1 && peakLocationReads <= 16,
      `expected parallel bounded location reads, saw peak=${peakLocationReads}`,
    );
    assertEquals(projectsCalls, 1);
    assertEquals(
      lanes.every((lane) => lane === "activity"),
      true,
      `expected pre-ready resync reads on activity lane, saw ${
        JSON.stringify(lanes)
      }`,
    );
  } finally {
    await adapter.core.stop();
    await server.shutdown();
  }
});
