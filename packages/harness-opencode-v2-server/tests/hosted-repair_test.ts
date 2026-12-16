// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { cfg } from "../../../tests/support/config.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import {
  bounded,
  resources,
  tempDir,
  test,
} from "../../../tests/support/resources.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { partID } from "../map.ts";
import { registration } from "../registration.ts";

type ContentOp = Parameters<
  NonNullable<Parameters<typeof testPublication>[1]>
>[1];

test("hosted V2 preserves a failed native point repair across page reads and acquires it on Retry", async function hostedRepair() {
  const { harness, messages } = cfg();
  const id = "opcv2-ses_repair", messageID = "msg_repair";
  const sessionPath = "/api/session/ses_repair";
  const raw = {
    id: "ses_repair",
    title: "Repair",
    projectID: "project",
    location: { directory: "/repo" },
    time: { created: 1, updated: 3 },
  };
  const reply = {
    id: messageID,
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 2 },
    content: [{ type: "text", text: "trusted prefix\n\n" }],
  };
  const keys: string[] = [];
  const unavailable = Promise.withResolvers<void>();
  const checkpointed = Promise.withResolvers<ContentOp>();
  const ready = Promise.withResolvers<ContentOp | undefined>();
  const connected = Promise.withResolvers<void>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let repaired: ContentOp | undefined;
  const encoder = new TextEncoder();
  function frame(value: object) {
    stream.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
  }
  function respond(request: Request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/info") {
      return Response.json({ version: "2.2.6", pid: 42 });
    }
    if (path === "/api/debug/location") return Response.json([]);
    if (path === "/api/session/active") return Response.json({ data: {} });
    if (path === "/api/shell") return Response.json({ data: [] });
    if (path === sessionPath) return Response.json({ data: raw });
    if (path === `${sessionPath}/inbox`) return Response.json({ data: [] });
    if (path === `${sessionPath}/message`) {
      return Response.json({ data: [reply], cursor: {} });
    }
    if (path === `${sessionPath}/message/${messageID}`) {
      keys.push(path);
      return keys.length === 1
        ? new Response(null, { status: 503 })
        : Response.json({
          data: {
            ...reply,
            content: [...reply.content, {
              type: "tool",
              id: "missing-tool",
              name: "read",
              executed: false,
              time: { created: 2, ran: 3, completed: 4 },
              state: {
                status: "completed",
                input: { path: "example.txt" },
                content: [{ type: "text", text: "repaired point" }],
              },
            }],
          },
        });
    }
    if (path === "/api/event") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            frame({ type: "server.connected", data: {} });
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response(null, { status: 404 });
  }
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    respond,
  );
  resources().defer("native repair server", () => server.shutdown());
  const serviceFile = `${await tempDir("v2-hosted-repair-")}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const { core } = hostedFixture(
    registration,
    { serviceFile, harness, messages },
    {},
    testPublication(messages),
  );
  resources().defer("hosted repair adapter", () => core.stop());
  await core.start({
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexUpsert() {},
    indexRemove() {},
    indexReset() {},
    bootstrapComplete() {},
    invalidate() {},
    content(sessionID, op) {
      if (sessionID !== id) return;
      if (op.op === "message.upsert") {
        repaired = op;
        if (
          op.message.parts.some(({ id }) =>
            id === partID(messageID, "tool", "missing-tool")
          )
        ) {
          checkpointed.resolve(op);
        }
      }
      if (op.op !== "stream.recovery") return;
      if (op.state === "unavailable") unavailable.resolve();
      if (op.state === "ready") ready.resolve(repaired);
    },
  });
  await bounded("native repair stream connected", connected.promise);
  core.subscriptions(id, 1);
  const initial = await core.listMessages(id, {});
  assert(JSON.stringify(initial.items).includes("trusted prefix"));
  frame({
    type: "session.tool.input.delta",
    data: {
      sessionID: raw.id,
      assistantMessageID: messageID,
      id: "missing-tool",
      delta: "missing native start",
    },
  });
  await bounded("point read reported unavailable", unavailable.promise);
  for (let read = 0; read < 2; read++) {
    const page = await core.listMessages(id, {});
    assertEquals(
      page.recovering.map(({ messageID, partID, state }) => ({
        messageID,
        partID,
        state,
      })),
      [
        {
          messageID,
          partID: partID(messageID, "tool", "missing-tool"),
          state: "unavailable",
        },
      ],
    );
    assert(JSON.stringify(page.items).includes("trusted prefix"));
    assertEquals(keys.length, 1);
  }
  await core.listMessages(id, { retryRecovery: true });
  const retryUpsert = await bounded(
    "non-terminal retry applied point repair",
    checkpointed.promise,
  );
  assert(retryUpsert.op === "message.upsert");
  assert(JSON.stringify(retryUpsert).includes("repaired point"));
  const recoveringPage = await core.listMessages(id, {});
  assertEquals(
    recoveringPage.recovering.map(({ messageID, partID, state }) => ({
      messageID,
      partID,
      state,
    })),
    [
      {
        messageID,
        partID: partID(messageID, "tool", "missing-tool"),
        state: "recovering",
      },
    ],
  );
  assertEquals(keys, Array(2).fill(`${sessionPath}/message/${messageID}`));
  frame({
    type: "session.step.ended",
    created: 5,
    data: {
      sessionID: raw.id,
      assistantMessageID: messageID,
      finish: "stop",
    },
  });
  const replacement = await bounded(
    "point repair settled ready after terminal edge",
    ready.promise,
  );
  assert(replacement?.op === "message.upsert");
  assert(
    replacement.message.parts.some(({ id }) =>
      id === partID(messageID, "tool", "missing-tool")
    ),
  );
  assert(JSON.stringify(replacement).includes("repaired point"));
  assertEquals(keys, Array(3).fill(`${sessionPath}/message/${messageID}`));
});

test("Transcript.readRepair preserves native sourceOrder from options.facts", async function repairUsesNativeFacts() {
  const { harness, messages } = cfg();
  const id = "opcv2-ses_repair_order", messageID = "msg_ten";
  const sessionPath = "/api/session/ses_repair_order";
  const raw = {
    id: "ses_repair_order",
    title: "Order",
    projectID: "project",
    location: { directory: "/repo" },
    time: { created: 1, updated: 3 },
  };
  const reply = {
    id: messageID,
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 2 },
    content: [{ type: "text", text: "native sequenced" }],
  };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/debug/location") return Response.json([]);
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/shell") return Response.json({ data: [] });
      if (path === sessionPath) return Response.json({ data: raw });
      if (path === `${sessionPath}/message/${messageID}`) {
        return Response.json({ data: reply });
      }
      if (path === `${sessionPath}/message`) {
        return Response.json({ data: [reply], cursor: {} });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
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
  resources().defer("repair order server", () => server.shutdown());
  const serviceFile = `${await tempDir("v2-repair-order-")}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const connected = Promise.withResolvers<void>();
  const { core, native } = hostedFixture(
    registration,
    { serviceFile, harness, messages },
    {},
    testPublication(messages),
  );
  await core.start({
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    content() {},
    invalidate() {},
    bootstrapComplete() {},
  });
  resources().defer("repair order adapter", () => core.stop());
  await bounded("connected", connected.promise);
  native.transcript.options.facts = () =>
    Promise.resolve({
      source: "sql:fixture",
      metadata: { boundaries: [] },
      contexts: { [messageID]: { order: 10, replyTo: "msg_user" } },
    });
  const fact = await native.transcript.readRepair(
    id,
    messageID,
    new AbortController().signal,
  );
  assertEquals(fact?.sourceOrder, 10);
});
