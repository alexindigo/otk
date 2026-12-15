// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { OpencodeV2ServerAdapter } from "../adapter.ts";
import { deliverySchema } from "../delivery.ts";
import { deliveryCoversTerminal } from "../metadata.ts";
import {
  testPublication,
  withTestReports,
} from "../../../tests/support/transcript-publication.ts";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";

test("V2 adapter preserves joined delivery receipts from supervision.terminals without DeliveryJoin or backfill", async () => {
  const root = await tempDir("v2-delivered-terminal-");
  const rows = new Map<string, Record<string, unknown>>();
  const receipt = {
    parentID: "opcv2-ses_parent",
    receipt: "msg_report",
    terminal: 200,
    runID: "run_1",
  };
  assertEquals(
    deliveryCoversTerminal(
      "opcv2-ses_parent",
      { terminal: 200, runID: "run_1" },
      receipt,
    ),
    true,
  );
  assertEquals(
    deliveryCoversTerminal(
      "opcv2-ses_parent",
      { terminal: 300, runID: "run_2" },
      receipt,
    ),
    false,
  );
  let joinCalls = 0;
  let backfillCalls = 0;
  const child = {
    id: "opcv2-ses_child",
    parentID: "opcv2-ses_parent",
    directory: "/repo",
    projectID: "proj",
    title: "Helper",
    timeCreated: 1,
    timeUpdated: 200,
    archived: false,
    status: "idle" as const,
    activity: {
      terminal: 200,
      runID: "run_1",
      outcome: "succeeded" as const,
      delivered: receipt,
    },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const digest = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    projects: () => Promise.resolve({ projects: [] }),
    catalog: () => Promise.reject(new Error("Unexpected catalog")),
    read(kind: string, input: { after?: string }) {
      if (kind === "supervision.terminals") {
        return Promise.resolve(input.after ? [] : [child]);
      }
      if (kind === "supervision.terminalsByID") return Promise.resolve([]);
      if (kind === "supervision.delivered") {
        joinCalls++;
        return Promise.resolve([]);
      }
      if (kind === "supervision.deliveries") {
        backfillCalls++;
        return Promise.resolve({ updates: [] });
      }
      return Promise.reject(new Error(`Unexpected read ${kind}`));
    },
    detail: () => Promise.reject(new Error("Unexpected detail")),
    transcriptMetadata: () => Promise.reject(new Error("Unexpected metadata")),
    observe() {},
    scope() {},
    release() {},
    deleted: () => Promise.resolve(),
    deleteIntent: () => Promise.resolve(),
  } as unknown as ConstructorParameters<typeof OpencodeV2ServerAdapter>[5];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/debug/location") return Response.json([]);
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
  let historyDone = false;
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
      if (phase === "v2-historical-publication-complete") historyDone = true;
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
        indexUpsert: (entry: { id: string }) => {
          rows.set(entry.id, entry as unknown as Record<string, unknown>);
        },
      } as unknown as Parameters<typeof adapter.core.start>[0],
    );
    await waitFor(() => Promise.resolve(historyDone), Boolean);
    const published = rows.get("opcv2-ses_child") as
      | { activity?: { delivered?: unknown } }
      | undefined;
    assertEquals(published?.activity?.delivered, receipt);
    assertEquals(joinCalls, 0);
    assertEquals(backfillCalls, 0);
  } finally {
    await adapter.core.stop();
    await server.shutdown();
  }
});

test("V2 adapter skips redundant DeliveryJoin for undelivered supervision.terminals rows already checked by attachDeliveryReceipts", async () => {
  const root = await tempDir("v2-undelivered-terminal-");
  let joinCalls = 0;
  let backfillCalls = 0;
  const events: string[] = [];
  const child = {
    id: "opcv2-ses_child",
    parentID: "opcv2-ses_parent",
    directory: "/repo",
    projectID: "proj",
    title: "Undelivered helper",
    timeCreated: 1,
    timeUpdated: 200,
    archived: false,
    status: "idle" as const,
    activity: {
      terminal: 200,
      runID: "run_1",
      outcome: "succeeded" as const,
    },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const digest = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    projects: () => Promise.resolve({ projects: [] }),
    catalog: () => Promise.reject(new Error("Unexpected catalog")),
    read(kind: string, input: { after?: string }) {
      if (kind === "supervision.terminals") {
        return Promise.resolve(input.after ? [] : [child]);
      }
      if (kind === "supervision.terminalsByID") return Promise.resolve([]);
      if (kind === "supervision.delivered") {
        joinCalls++;
        return Promise.resolve([]);
      }
      if (kind === "supervision.deliveries") {
        backfillCalls++;
        events.push("backfill");
        return Promise.resolve({ updates: [], complete: true, cursor: "" });
      }
      return Promise.reject(new Error(`Unexpected read ${kind}`));
    },
    detail: () => Promise.reject(new Error("Unexpected detail")),
    transcriptMetadata: () => Promise.reject(new Error("Unexpected metadata")),
    observe() {},
    scope() {},
    release() {},
    deleted: () => Promise.resolve(),
    deleteIntent: () => Promise.resolve(),
  } as unknown as ConstructorParameters<typeof OpencodeV2ServerAdapter>[5];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/debug/location") return Response.json([]);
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
  let historyDone = false;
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
      if (phase === "v2-historical-publication-complete") {
        historyDone = true;
        events.push("history-complete");
      }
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
    await waitFor(() => Promise.resolve(historyDone), Boolean);
    await waitFor(() => Promise.resolve(backfillCalls), (n) => n >= 1);
    assertEquals(
      joinCalls,
      0,
      "supervision.terminals rows already passed through attachDeliveryReceipts",
    );
    assertEquals(events[0], "backfill");
  } finally {
    await adapter.core.stop();
    await server.shutdown();
  }
});

Deno.test("deliverySchema caches PRAGMA table_info once per DB connection", () => {
  let pragmas = 0;
  const fakeDb = {
    prepare(sql: string) {
      if (sql.startsWith("PRAGMA table_info")) pragmas++;
      return {
        all() {
          if (sql.includes("session_part")) return [{ name: "session_id" }];
          return [
            { name: "created" },
            { name: "aggregate_id" },
            { name: "type" },
            { name: "data" },
            { name: "seq" },
          ];
        },
      };
    },
  } as unknown as Parameters<typeof deliverySchema>[0];
  assertEquals(deliverySchema(fakeDb), { split: true, receiptBound: true });
  assertEquals(deliverySchema(fakeDb), { split: true, receiptBound: true });
  assertEquals(pragmas, 2, "PRAGMA table_info must run once per DB connection");
});

test("V2 adapter starts DeliveryBackfill immediately during catch-up before v2-historical-publication-complete", async () => {
  const root = await tempDir("v2-live-backfill-");
  const releasePage2 = Promise.withResolvers<void>();
  let backfillCalls = 0;
  let historyDone = false;
  const child = {
    id: "opcv2-ses_child",
    parentID: "opcv2-ses_parent",
    directory: "/repo",
    projectID: "proj",
    title: "Undelivered helper",
    timeCreated: 1,
    timeUpdated: 200,
    archived: false,
    status: "idle" as const,
    activity: {
      terminal: 200,
      runID: "run_1",
      outcome: "succeeded" as const,
    },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const digest = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    projects: () => Promise.resolve({ projects: [] }),
    catalog: () => Promise.reject(new Error("Unexpected catalog")),
    async read(kind: string, input: { after?: string }) {
      if (kind === "supervision.terminals") {
        if (!input.after) return [child];
        await releasePage2.promise;
        return [];
      }
      if (kind === "supervision.terminalsByID") return [];
      if (kind === "supervision.delivered") return [];
      if (kind === "supervision.deliveries") {
        backfillCalls++;
        return { updates: [], complete: true, cursor: "" };
      }
      throw new Error(`Unexpected read ${kind}`);
    },
    detail: () => Promise.reject(new Error("Unexpected detail")),
    transcriptMetadata: () => Promise.reject(new Error("Unexpected metadata")),
    observe() {},
    scope() {},
    release() {},
    deleted: () => Promise.resolve(),
    deleteIntent: () => Promise.resolve(),
  } as unknown as ConstructorParameters<typeof OpencodeV2ServerAdapter>[5];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/debug/location") return Response.json([]);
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
      if (phase === "v2-historical-publication-complete") historyDone = true;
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
    await waitFor(() => Promise.resolve(backfillCalls), (n) => n >= 1, 1500);
    assertEquals(
      historyDone,
      false,
      "DeliveryBackfill must run before v2-historical-publication-complete",
    );
    releasePage2.resolve();
    await waitFor(() => Promise.resolve(historyDone), Boolean);
  } finally {
    releasePage2.resolve();
    await adapter.core.stop();
    await server.shutdown();
  }
});
