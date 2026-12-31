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
import { type Reply, ScriptedServer } from "./server.ts";

function hosted(replies: Record<string, Reply> = {}) {
  const server = new ScriptedServer(threadReplies(replies));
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
  return {
    server,
    core,
    ops,
    diagnostics,
    start: () => core.core.start(sink),
    async until(ready: () => unknown) {
      while (!ready()) await arrival.promise;
    },
  };
}

Deno.test("OTK's bridge accepts a whole Codex turn without complaint", async () => {
  const { server, core, ops, diagnostics, start, until } = hosted();
  await start();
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
  await until(finished);
  const end = finished();
  const [part] = end?.op === "message.upsert" ? end.message.parts : [];
  assertEquals(JSON.stringify(part).includes("Hi there"), true);
  assertEquals(diagnostics, []);
  await core.core.stop();
});

Deno.test("OTK offers everything the adapter can do", async () => {
  const { core, start, diagnostics } = hosted({
    "account/read": () => ({ account: null, requiresOpenaiAuth: true }),
    "thread/name/set": () => ({}),
  });
  await start();
  const { capabilities } = core;
  // OTK hides a whole group when one of its members is missing.
  for (
    const name of [
      "prompt",
      "permissions",
      "questions",
      "sessionActions",
      "sessionArchive",
      "history",
      "providers",
    ] as const
  ) assertEquals([name, !!capabilities[name]], [name, true]);
  const [account] = await capabilities.providers!.list({});
  const [method] = account.methods;
  assertEquals(
    method.kind === "external" && [method.source?.state, method.source?.reason],
    ["signed-out", "Run codex login in this container."],
  );
  const renamed = await capabilities.sessionActions!.rename("cdxv1-th", "New");
  assertEquals(renamed.title, "New");
  assertEquals(diagnostics, []);
  await core.core.stop();
});

Deno.test("OTK shows a human-only approval but cannot pick it by itself", async () => {
  const { server, core, ops, start, until } = hosted();
  await start();
  core.core.subscriptions("cdxv1-th", 1);
  await core.capabilities.prompt!.prompt({
    sessionID: "cdxv1-th",
    messageID: "m1",
    mode: "normal",
    parts: [{ kind: "text", text: "Hello" }],
  });
  const reply = server.child.ask(0, "item/commandExecution/requestApproval", {
    threadId: "th",
    turnId: "t1",
    itemId: "c1",
    kind: "humanCommand",
    command: "deploy",
    availableDecisions: ["accept", "decline", "cancel"],
  });
  const asked = () => ops.find((op) => op.op === "permission.upsert");
  await until(asked);
  const op = asked();
  if (op?.op !== "permission.upsert") throw new Error("No permission shown");
  const { options, id: requestID, sessionID } = op.request;
  // OTK picks nothing but a sole `allow_once`.
  assertEquals(options.map(({ label, kind }) => [label, kind]), [
    ["Allow once", "codex.accept-once"],
    ["Decline", "reject_once"],
    ["Decline and stop", "reject_once"],
  ]);
  await core.capabilities.permissions!.replyPermission({
    sessionID,
    requestID,
    optionId: "accept",
  });
  assertEquals((await reply).result, { decision: "accept" });
  assertEquals(
    await core.capabilities.permissions!.listPermissions("cdxv1-th"),
    [],
  );
  await core.core.stop();
});
