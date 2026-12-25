// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { InstanceID, Process } from "@otk/contract";
import {
  type ContentOp,
  type HarnessSink,
  hostContractAdapter,
  TranscriptPublication,
} from "../../../tests/support/contract-host.ts";
import { CodexAdapter, registration } from "../adapter.ts";
import { threadReplies } from "./fixture.ts";
import { ScriptedServer } from "./server.ts";

Deno.test("OTK's bridge accepts a whole Codex turn without complaint", async () => {
  const server = new ScriptedServer(threadReplies());
  const publication = new TranscriptPublication({
    replayops: 128,
    replaybytes: 64 * 1024,
  });
  const ops: ContentOp[] = [], diagnostics: unknown[] = [];
  let arrival = Promise.withResolvers<void>();
  const sink: HarnessSink = {
    connection() {},
    error: (value) => diagnostics.push(value),
    content(_id, op) {
      ops.push(op);
      arrival.resolve();
      arrival = Promise.withResolvers<void>();
    },
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    bootstrapComplete() {},
    invalidate: (value) => diagnostics.push(value),
  };
  publication.bind(sink.content);
  const process = {
    pipe: (_input, { signal }) => server.pipe(signal),
    which: ({ name }) => Promise.resolve({ path: `/usr/bin/${name}` }),
  } as Pick<Process, "pipe" | "which"> as Process;
  const core = hostContractAdapter({
    adapter: (report) =>
      new CodexAdapter({
        instanceID: "codex" as InstanceID,
        report,
        log: ({ text }) => diagnostics.push(text),
      }),
    registration,
    environment: { id: "place", epoch: 1, facets: { process } },
    settings: {},
    sink,
    publication,
    bridgeDeps: {
      now: () => 100,
      diagnostic: (value) => diagnostics.push(value),
      recoveryPolicy: { recoveryconcurrency: 1, recoverypending: 4 },
    },
  });
  await core.core.start(sink);
  core.core.subscriptions("cdxv1-th", 1);
  await core.capabilities.prompt!.prompt({
    sessionID: "cdxv1-th",
    messageID: "m1",
    mode: "normal",
    parts: [{ kind: "text", text: "Hello" }],
  });
  const item = { type: "agentMessage", id: "a1", text: "" };
  for (
    const [method, params] of [
      ["item/completed", {
        item: {
          type: "userMessage",
          id: "u1",
          clientId: "m1",
          content: [{ type: "text", text: "Hello" }],
        },
      }],
      ["item/started", { item }],
      ["item/agentMessage/delta", { itemId: "a1", delta: "Hi " }],
      ["item/agentMessage/delta", { itemId: "a1", delta: "there" }],
      ["item/completed", { item: { ...item, text: "Hi there" } }],
      ["turn/completed", { turn: { id: "t1", status: "completed" } }],
    ] as const
  ) {
    await server.child.notify(method, {
      threadId: "th",
      turnId: "t1",
      ...params,
    });
  }
  const finished = () =>
    ops.findLast((op) =>
      op.op === "message.upsert" && op.message.role === "assistant" &&
      op.message.terminal
    );
  while (!finished()) await arrival.promise;
  const end = finished();
  const [part] = end?.op === "message.upsert" ? end.message.parts : [];
  assertEquals(JSON.stringify(part).includes("Hi there"), true);
  assertEquals(diagnostics, []);
  await core.core.stop();
});
