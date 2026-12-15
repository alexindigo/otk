// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { Admission } from "@otk/contract";
import { createSerializedReview, reviewActivity } from "../activity-review.ts";
import { registration } from "../registration.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";

Deno.test("V2 reviews live activity serially and drops a pending review after cancellation", async function reviewUntilAborted() {
  const controller = new AbortController();
  const secondWait = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let waits = 0;
  let checks = 0;
  const review = reviewActivity(controller.signal, async function check() {
    checks++;
    entered.resolve();
    await release.promise;
  }, function wait(signal) {
    assertStrictEquals(signal, controller.signal);
    if (++waits === 1) return Promise.resolve();
    secondEntered.resolve();
    return secondWait.promise;
  });
  await entered.promise;
  assertEquals([waits, checks], [1, 1]);
  release.resolve();
  await secondEntered.promise;
  assertEquals([waits, checks], [2, 1]);
  controller.abort();
  secondWait.resolve();
  await review;
  assertEquals(checks, 1);
});

Deno.test("V2 wakes the real activity review wait on stream cancellation", async function cancelReviewTimer() {
  const controller = new AbortController();
  const review = reviewActivity(controller.signal, function check() {
    throw new Error("An aborted stream must not review activity");
  });
  controller.abort();
  await review;
});

Deno.test("createSerializedReview coalesces concurrent runs and aborts on cancel", async () => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let runs = 0;
  const guard = createSerializedReview(controller.signal, async () => {
    runs++;
    entered.resolve();
    await release.promise;
  });
  const first = guard.run();
  const duplicate = guard.run();
  await entered.promise;
  assertStrictEquals(first, duplicate);
  assertEquals(runs, 1);
  release.resolve();
  await first;
  guard.cancel();
});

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
      if (path.endsWith("/message")) {
        return Response.json({ data: [], cursor: {} });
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
  const admission: Admission = {
    acquire({ lane }, { signal }) {
      lanes.push(lane);
      if (backgroundSaturated && lane === "background") {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      }
      return Promise.resolve({ release() {} });
    },
  };
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      activityReviewMs: 15,
    },
    { admission },
    testPublication(settings.messages),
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
        indexUpsert: (entry: {
          id: string;
          status: string;
          activity?: { work?: { keys: string[] } };
        }) => {
          rows.set(entry.id, entry);
        },
      } as unknown as Parameters<typeof host.core.start>[0],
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
    await host.core.stop();
    await server.shutdown();
  }
});

test("V2 live SSE refresh ignores trailing empty succeeded idle and preserves failed terminal", async () => {
  const root = await tempDir("v2-empty-idle-live-");
  const rows = new Map<
    string,
    {
      id: string;
      status: string;
      activity?: {
        terminal?: number;
        outcome?: string;
        runID?: string;
        terminalFailure?: { facts?: { reason?: string } };
      };
    }
  >();
  let sseController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const encoder = new TextEncoder();
  const pushSse = (event: unknown) => {
    sseController?.enqueue(
      encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
    );
  };
  let phase: "failed" | "empty-succeeded" = "failed";
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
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
        return Response.json({ data: {} });
      }
      if (path === "/api/session/ses_child") {
        return Response.json({
          data: {
            id: "ses_child",
            parentID: "ses_parent",
            projectID: "p",
            location: { directory: "/repo" },
            title: "Child session",
            outcome: phase === "failed" ? "failed" : "succeeded",
            time: phase === "failed"
              ? { created: 100, updated: 150, busy: 140, idle: 200 }
              : { created: 100, updated: 150, busy: 240, idle: 250 },
          },
        });
      }
      if (path === "/api/session/ses_child/message") {
        return Response.json({
          data: phase === "failed"
            ? [
              {
                id: "msg_fail",
                type: "idle",
                outcome: "failed",
                time: { created: 200 },
                error: {
                  type: "provider.content-filter",
                  message: "Blocked by filter",
                },
              },
              { id: "msg_asst", type: "assistant", time: { created: 150 } },
            ]
            : [
              {
                id: "msg_empty",
                type: "idle",
                outcome: "succeeded",
                time: { created: 250 },
              },
              {
                id: "msg_fail",
                type: "idle",
                outcome: "failed",
                time: { created: 200 },
                error: {
                  type: "provider.content-filter",
                  message: "Blocked by filter",
                },
              },
              { id: "msg_asst", type: "assistant", time: { created: 150 } },
            ],
          cursor: {},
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
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      activityReviewMs: 60_000,
    },
    {},
    testPublication(settings.messages),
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
        indexUpsert: (entry: {
          id: string;
          status: string;
          activity?: {
            terminal?: number;
            outcome?: string;
            runID?: string;
            terminalFailure?: { facts?: { reason?: string } };
          };
        }) => {
          rows.set(entry.id, entry);
        },
      } as unknown as Parameters<typeof host.core.start>[0],
    );
    pushSse({
      id: "evt_fail",
      type: "session.execution.failed",
      created: 200,
      data: {
        sessionID: "ses_child",
        error: {
          type: "provider.content-filter",
          message: "Blocked by filter",
        },
      },
    });
    await waitFor(
      () => Promise.resolve(rows.get("opcv2-ses_child")?.activity?.terminal),
      (terminal) => terminal === 200,
    );
    assertEquals(rows.get("opcv2-ses_child")?.activity?.outcome, "failed");
    assertEquals(rows.get("opcv2-ses_child")?.activity?.runID, "msg_fail");

    // Emit the bogus trailing empty succeeded idle event and ensure it never
    // poisons latestTerminal or overwrites the failed outcome.
    phase = "empty-succeeded";
    let settled = false;
    pushSse({
      id: "evt_empty",
      type: "session.execution.succeeded",
      created: 250,
      data: { sessionID: "ses_child" },
    });
    // Follow with a metadata update to prove the refresh queue drained cleanly.
    pushSse({
      id: "evt_meta",
      type: "session.metadata.updated",
      created: 260,
      data: { sessionID: "ses_child" },
    });
    await waitFor(() => {
      const row = rows.get("opcv2-ses_child");
      if (
        row?.activity?.terminal === 200 && row.activity.outcome === "failed"
      ) {
        settled = true;
      }
      return Promise.resolve(settled);
    }, Boolean);
    // Give the refresh queue a short tick to process the queued events.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const finalRow = rows.get("opcv2-ses_child");
    assertEquals(finalRow?.activity?.terminal, 200);
    assertEquals(finalRow?.activity?.outcome, "failed");
    assertEquals(finalRow?.activity?.runID, "msg_fail");
    assertEquals(
      finalRow?.activity?.terminalFailure?.facts?.reason,
      "Blocked by filter",
    );
  } finally {
    await host.core.stop();
    await server.shutdown();
  }
});
