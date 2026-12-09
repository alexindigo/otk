// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { RequestFailure } from "@otk/client";
import type { Harness } from "@otk/harness";
import { startApplication } from "../../../application.ts";
import { claimProvenSession } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { startInstance } from "../../../core/service.ts";
import { WsClient } from "../../support/ws-client.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { cfg, fixture } from "./support.ts";

const id = "tstv1-target";
const model = { provider: "provider", model: "model" };
const prompt = {
  sessionID: id,
  mode: "normal",
  parts: [{ kind: "text", text: "hello" }],
  model,
};

async function settings() {
  const config = cfg();
  config.state.path = await fixture();
  config.server.port = 0;
  config.auth.type = "none";
  return config;
}

test("capability effects use the owner rather than the registered default port", async () => {
  const trace: unknown[] = [];
  const session = {
    id: "tstv1-fork",
    title: "fork",
    directory: "/project",
    projectID: "project",
    time: { created: 1, updated: 2 },
    archived: false,
  };
  const host = stub({
    prompt: {
      prompt: () => Promise.reject(new Error("wrong prompt owner")),
      abort: () => Promise.reject(new Error("wrong abort owner")),
    },
    "shell.terminate": {
      terminate: () => Promise.reject(new Error("wrong shell owner")),
    },
  });
  const other: Harness = stub({
    prompt: {
      async prompt(input, operation) {
        assert(operation);
        await operation.beforeEffect();
        trace.push(["prompt", input]);
      },
      abort: (id) => {
        trace.push(["abort", id]);
        return Promise.resolve();
      },
      withdraw: (id, message) => {
        trace.push(["withdraw", id, message]);
        return Promise.resolve({ state: "withdrawn" });
      },
    },
    sessionActions: {
      compact: (id, model) => {
        trace.push(["compact", id, model]);
        return Promise.resolve();
      },
      fork: (id, through) => {
        trace.push(["fork", id, through]);
        return Promise.resolve(session);
      },
      remove: (id) => {
        trace.push(["delete", id]);
        return Promise.resolve();
      },
      rename: (id, title) => {
        trace.push(["rename", id, title]);
        return Promise.resolve({ ...session, id, title });
      },
    },
  });
  other.core.start = (sink) => {
    sink.connection("connected");
    return Promise.resolve();
  };
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const runtime = instances.add({ id: "other", kind: "stub" }, other);
  const config = await settings();
  const diagnostics: string[] = [];
  const app = await startApplication(config, instances, config.state.path, {
    diagnostic: (_level, message) => diagnostics.push(message),
  });
  const ws = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
  try {
    await startInstance(runtime, app.index, app.ownership, app.connections);
    assert(
      await claimProvenSession(app.ownership.scope(runtime.publication()), id),
    );
    await ws.connect();
    assertEquals(await ws.rpc("session.prompt", prompt), null);
    assertEquals(await ws.rpc("session.abort", { sessionID: id }), null);
    assertEquals(
      await ws.rpc("session.withdraw", { sessionID: id, messageID: "draft" }),
      { state: "withdrawn" },
    );
    assertEquals(
      await ws.rpc("session.compact", { sessionID: id, model }),
      null,
    );
    assertEquals(
      await ws.rpc("session.fork", { sessionID: id, through: "message" }),
      session,
    );
    assertEquals(app.ownership.get(session.id), "other");
    assertEquals(
      await ws.rpc("session.rename", { sessionID: id, title: " next " }),
      { ...session, id, title: "next" },
    );
    assertEquals(await ws.rpc("session.delete", { sessionID: id }), null);
    const error = await assertRejects(
      () =>
        ws.rpc("shell.terminate", { sessionID: id, shellID: "same-local-id" }),
      RequestFailure,
    );
    assertEquals(error.failure.code, "capability");
    assertEquals(error.failure.facts?.outcome, "rejected");
    assert(
      diagnostics.some((line) =>
        line.includes(
          `operation shell.terminate ${error.failure.diagnosticID}`,
        ) && line.includes("shell.terminate")
      ),
    );
    // Even older clients that omit the ID get a durable identity for recovery.
    const submitted = (trace[0] as [string, { messageID: string }])[1];
    assert(/^msg_[a-zA-Z0-9]{20,40}$/.test(submitted.messageID));
    assertEquals(trace, [
      ["prompt", {
        ...prompt,
        messageID: submitted.messageID,
        agent: undefined,
        variant: undefined,
      }],
      ["abort", id],
      ["withdraw", id, "draft"],
      ["compact", id, model],
      ["fork", id, "message"],
      ["rename", id, "next"],
      ["delete", id],
    ]);
  } finally {
    await ws.close();
    await app.stop();
  }
});

test("capability effects resolve the sole instance while session indexing is pending", async () => {
  const calls: string[] = [];
  const host = stub({
    prompt: {
      prompt: () => Promise.resolve(),
      abort: (key) => {
        calls.push(key);
        return Promise.resolve();
      },
    },
  });
  const config = await settings();
  const app = await startApplication(
    config,
    new InstanceRegistry({ id: "host", kind: "stub" }, host),
    config.state.path,
  );
  try {
    assertEquals(app.ownership.get(id), undefined);
    assertEquals(
      await app.connections.rpc.dispatch("session.abort", { sessionID: id }),
      null,
    );
    assertEquals(calls, [id]);
  } finally {
    await app.stop();
  }
});
