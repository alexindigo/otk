// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { OpencodeV2ServerAdapter } from "../adapter.ts";
import {
  testPublication,
  withTestReports,
} from "../../../tests/support/transcript-publication.ts";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";

test("V2 activity-review uses activity lane and does not block live EventRefresh when parked or background-saturated", async () => {
  const root = await tempDir("v2-activity-review-");
  const rows = new Map<
    string,
    { id: string; status: string; activity?: { work?: { keys: string[] } } }
  >();
  const lanes: string[] = [];
  const reviewParked = Promise.withResolvers<void>();
  const releaseReview = Promise.withResolvers<void>();
  let activeCalls = 0;
  let sseController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const encoder = new TextEncoder();
  const pushSse = (event: unknown) => {
    sseController?.enqueue(
      encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
    );
  };
  let liveRunning = false;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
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
      if (path === "/api/session/active") {
        activeCalls++;
        if (activeCalls === 1) {
          return Response.json({ data: { ses_a: { busy: true } } });
        }
        // Second active call is the periodic activity-review: park it!
        if (activeCalls === 2) {
          reviewParked.resolve();
          await releaseReview.promise;
        }
        return Response.json({
          data: {
            ses_a: { busy: true },
            ...(liveRunning ? { ses_b: { busy: true } } : {}),
          },
        });
      }
      if (path === "/api/session/ses_a") {
        return Response.json({
          data: {
            id: "ses_a",
            projectID: "p",
            location: { directory: "/repo" },
            title: "Session A",
            time: { created: 1, updated: 10, busy: 10 },
          },
        });
      }
      if (path === "/api/session/ses_b") {
        return Response.json({
          data: {
            id: "ses_b",
            projectID: "p",
            location: { directory: "/repo" },
            title: "Session B",
            time: {
              created: 1,
              updated: 20,
              busy: liveRunning ? 20 : undefined,
            },
          },
        });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(controller) {
              sseController = controller;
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
  // Saturate background admission permanently after startup to prove
  // activity-review runs on the activity lane rather than background.
  let backgroundSaturated = false;
  const sesA = {
    id: "ses_a",
    projectID: "p",
    location: { directory: "/repo" },
    title: "Session A",
    time: { created: 1, updated: 10, busy: 10 },
  };
  const digest = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    projects: () => Promise.resolve({ projects: [] }),
    catalog: () => Promise.reject(new Error("Unexpected catalog")),
    read(kind: string, input?: { ids?: string[] }) {
      if (kind === "supervision.terminals") return Promise.resolve([]);
      if (kind === "opcv2.sessions") {
        return Promise.resolve(
          input?.ids?.includes("opcv2-ses_a") ? [sesA] : [],
        );
      }
      return Promise.resolve([]);
    },
    admission(
      signal: AbortSignal,
      lane: string,
    ): Promise<() => void> {
      lanes.push(lane);
      if (backgroundSaturated && lane === "background") {
        return new Promise<() => void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      }
      return Promise.resolve(() => {});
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
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      activityReviewMs: 15,
    },
    testPublication(settings.messages),
    undefined,
    () => {},
    fetch,
    digest,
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
        indexUpsert: (entry: {
          id: string;
          status: string;
          activity?: { work?: { keys: string[] } };
        }) => {
          rows.set(entry.id, entry);
        },
      } as unknown as Parameters<typeof adapter.core.start>[0],
    );
    backgroundSaturated = true;
    // Wait until periodic activity-review fires and parks on /api/session/active
    // despite background lane being saturated.
    await reviewParked.promise;
    assertEquals(
      lanes.includes("activity"),
      true,
      "activity-review must acquire the activity lane",
    );

    // While activity-review is still parked, emit a live execution.started event
    // for ses_b and verify EventRefresh updates its green work key immediately.
    liveRunning = true;
    pushSse({
      type: "session.execution.started",
      created: 20,
      data: { sessionID: "ses_b" },
    });
    await waitFor(
      () => Promise.resolve(rows.get("opcv2-ses_b")?.activity?.work?.keys),
      (keys) => !!keys?.some((key) => key.startsWith("execution:")),
    );
    assertEquals(rows.get("opcv2-ses_b")?.status, "busy");
  } finally {
    releaseReview.resolve();
    await adapter.core.stop();
    await server.shutdown();
  }
});
