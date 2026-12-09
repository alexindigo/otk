// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { RequestFailure } from "@otk/client";
import type {
  HistoryCapability,
  HistoryEntry,
  PromptPart,
} from "@otk/protocol";
import { startApplication } from "../../../application.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { readExecution } from "../../../core/mod.ts";
import { WsClient } from "../../support/ws-client.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { cfg, fixture } from "./support.ts";

test("an unavailable singleton reader leaves the method free for an explicit contribution", async () => {
  const config = cfg();
  config.state.path = await fixture();
  config.server.port = 0;
  config.auth.type = "none";
  const app = await startApplication(
    config,
    InstanceRegistry.standalone(stub()),
    config.state.path,
  );
  try {
    const rpc = app.connections.rpc;
    const result = { providers: [], defaultState: "unknown" } as const;
    rpc.register("models.list", {
      params: () => undefined,
      execution: readExecution(() => ({})),
      handler: () => ({ ...result, providers: [] }),
    });
    assertEquals(await rpc.dispatch("models.list", {}), result);
  } finally {
    await app.stop();
  }
});

test("capability reads forward golden arguments and cancellation only to the session owner", async () => {
  const id = "tstv1-other";
  const trace: unknown[] = [];
  const gate = Promise.withResolvers<void>();
  const modelResult = { providers: [], defaultState: "unknown" } as const;
  const ref = { messageID: "owner-message", partID: "attachment" };
  const upload = {
    kind: "file",
    source: "upload",
    mime: "text/plain",
    dataBase64: "YQ==",
    name: "example.txt",
  } as const satisfies PromptPart;
  const historyResult: HistoryEntry = {
    input: "other prompt",
    time: 5,
    mode: "normal" as const,
    parts: [{
      ...ref,
      kind: "file" as const,
      source: "history" as const,
      mime: "text/plain",
      name: "example.txt",
      size: 1,
    }],
  };
  const history: HistoryCapability = {
    entry: (session, message, signal) => {
      trace.push(["entry", session, message, signal]);
      return Promise.resolve(historyResult);
    },
    listHistory: () => Promise.resolve([]),
    attachment: () => Promise.resolve(upload),
    attachments: (refs, signal) => {
      trace.push(["attachments", refs, signal]);
      return Promise.resolve(refs.map((ref) => ({ ref, part: upload })));
    },
  };
  const host = stub({
    models: {
      listModels: () => Promise.reject(new Error("wrong model owner")),
    },
    files: { findFiles: () => Promise.reject(new Error("wrong files owner")) },
    history: {
      ...history,
      entry: () => Promise.reject(new Error("wrong entry owner")),
      attachments: () => Promise.reject(new Error("wrong attachment owner")),
    },
  });
  const other = stub({
    models: {
      async listModels(session, signal) {
        trace.push(["models", session, signal]);
        await gate.promise;
        return { ...modelResult, providers: [] };
      },
    },
    agents: {
      listAgents(session, primary, signal) {
        trace.push(["agents", session, primary, signal]);
        return Promise.resolve([]);
      },
    },
    history,
  });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const runtime = instances.add({ id: "other", kind: "stub" }, other);
  const config = cfg();
  config.state.path = await fixture();
  config.server.port = 0;
  config.auth.type = "none";
  const diagnostics: string[] = [];
  const app = await startApplication(config, instances, config.state.path, {
    diagnostic: (_level, message) => diagnostics.push(message),
  });
  const ws = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
  try {
    assert(await app.ownership.scope(runtime.publication()).claimProven!(id));
    await ws.connect();
    const rpc = app.connections.rpc;
    const request = new AbortController();
    const model = rpc.dispatch("models.list", { sessionID: id }, undefined, {
      signal: request.signal,
    });
    try {
      assertStrictEquals((trace[0] as unknown[])?.[2], request.signal);
      request.abort();
      assertEquals(((trace[0] as unknown[])[2] as AbortSignal).aborted, true);
    } finally {
      gate.resolve();
      assertEquals(await model, modelResult);
    }
    assertEquals(
      await rpc.dispatch("agents.list", { sessionID: id, primary: true }),
      [],
    );
    const entry = await rpc.dispatch("history.prompt", {
      sessionID: id,
      messageID: ref.messageID,
    }) as HistoryEntry;
    const part = entry.parts[0];
    assert(part.kind === "file" && part.source === "history");
    assert(part.partID !== ref.partID);
    assertEquals(
      { ...entry, parts: [{ ...part, partID: ref.partID }] },
      historyResult,
    );
    const issued = { ...ref, partID: part.partID };
    assertEquals(
      await rpc.dispatch("history.attachments", { refs: [issued] }),
      { items: [{ ref: issued, part: upload }] },
    );
    const denied = async (
      method: string,
      params: unknown,
      code: string,
      cause: string,
    ) => {
      const error = await assertRejects(
        () => ws.rpc(method, params),
        RequestFailure,
      );
      assertEquals(error.failure.code, code);
      assert(
        diagnostics.some((line) =>
          line.includes(`operation ${method} ${error.failure.diagnosticID}`) &&
          line.includes(cause)
        ),
      );
    };
    await denied(
      "find.files",
      { sessionID: id, query: "file" },
      "capability",
      "files",
    );
    await denied(
      "models.list",
      { sessionID: "tstv1-unknown" },
      "session",
      "tstv1-unknown",
    );
    await denied(
      "history.attachments",
      { refs: [{ ...ref, partID: "unknown" }] },
      "session.owner",
      "unknown",
    );
    assertEquals(trace, [
      ["models", id, request.signal],
      ["agents", id, true, undefined],
      ["entry", id, ref.messageID, undefined],
      ["attachments", [ref], undefined],
    ]);
  } finally {
    await ws.close();
    await app.stop();
  }
});
