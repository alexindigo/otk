// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { Process, Storage } from "@otk/contract";
import { SessionSupervision } from "../../../core/index/supervision.ts";
import { OperationFailure } from "../../../tests/support/contract-host.ts";
import { AdapterFailure, decodeStorageRecord } from "../acp.ts";
import { acpSessionFact } from "../adapter.ts";
import {
  configCatalog,
  configCatalogEqual,
  directoryAgentCatalog,
  mergeCliModels,
  mergeConfigCatalog,
  parseCliModels,
  parseConfigCatalog,
  serializeConfigCatalog,
} from "../catalogs.ts";
import { antigravitySessionID as ids } from "../ids.ts";
import { permissionResponse } from "../permissions.ts";
import { toolUpdate } from "../protocol.ts";
import { acpUpdateTimestamp, promptBlocks } from "../transcript.ts";
import {
  directory,
  fake,
  fixture,
  home,
  id,
  nativeConfig,
  streamedPrompt,
  updateText,
} from "./fixture.ts";

function memoryStorage(initial = new Map<string, unknown>()): {
  storage: Storage;
  entries: Map<string, unknown>;
} {
  const entries = new Map(initial);
  const storage: Storage = {
    get({ key }) {
      return Promise.resolve({ value: entries.get(key) });
    },
    put({ key, value }) {
      entries.set(key, structuredClone(value));
      return Promise.resolve({});
    },
    delete({ key }) {
      entries.delete(key);
      return Promise.resolve({});
    },
    scan({ prefix }) {
      const items = [...entries.entries()]
        .filter(([key]) => !prefix || key.startsWith(prefix))
        .map(([key, value]) => ({ key, value }));
      return Promise.resolve({ items });
    },
    batch({ writes }) {
      for (const write of writes) {
        if (write.kind === "put") {
          entries.set(write.key, structuredClone(write.value));
        } else entries.delete(write.key);
      }
      return Promise.resolve({});
    },
  };
  return { storage, entries };
}

function cliProcess(stdout: () => string | Promise<string>) {
  const calls: string[][] = [];
  const process: Pick<Process, "run" | "output"> = {
    run({ argv }, { signal }) {
      signal.throwIfAborted();
      const [program, flag, , action, path] = argv;
      calls.push([program, flag, action, path]);
      return Promise.resolve({ handle: "models" });
    },
    async output({ handle }, { signal }) {
      assertEquals(handle, "models");
      signal.throwIfAborted();
      return {
        stdout: new Response(await stdout()).body!,
        stderr: new Response("Loading models...").body!,
      };
    },
  };
  return { process, calls };
}

Deno.test("ACP executor model errors reach the terminal message, failure fact and failed activity", async () => {
  const reason =
    "failed to construct executor: unknown model key retired-model: model not found";
  const peer = fake(false, {
    promptOutcome: "succeeded",
    promptWithoutReply: true,
    beforeRequest: async (method, params, server) => {
      if (method === "session/prompt") {
        await server.notify({
          sessionId: params.sessionId,
          update: updateText("agent_message_chunk", reason),
        });
      }
    },
  });
  peer.publishPromptUpdate.resolve();
  peer.finishPrompt.resolve();
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    await f.adapter.core.createSession({ directory });
    f.adapter.core.subscriptions(id, 1);
    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      messageID: "executor-error",
      mode: "normal",
      parts: [{ kind: "text", text: "Try the model" }],
    });
    const terminal = f.reports.flatMap((report) =>
      report.upsert?.messages ?? []
    )
      .findLast((message) =>
        message.id === "executor-error:assistant" && message.terminal
      );
    assertEquals(terminal?.error, { kind: "native", message: reason });
    assertEquals(terminal?.interrupted, false);
    const failure = f.reports.findLast((report) =>
      report.state?.failure?.observations.length
    )?.state?.failure;
    assertEquals(failure?.observations[0].message, reason);
    const activity = f.sessionReports.flatMap((report) => report.activity ?? [])
      .findLast((activity) => activity.state === "ended");
    assertEquals(activity?.outcome, "error");
    assertEquals(activity?.terminal?.outcome, "failed");
    assertEquals(activity?.cause, reason);
  } finally {
    await f.adapter.core.stop();
  }
});

for (
  const [outcome, promptWithoutReply] of [
    ["succeeded", false],
    ["interrupted", false],
    ["failed", false],
    ["failed", true],
  ] as const
) {
  const description = promptWithoutReply
    ? `${outcome} before a reply`
    : outcome;
  Deno.test(`ACP prompt emits one supervised run: ${description}`, async () => {
    const peer = fake(false, { promptOutcome: outcome, promptWithoutReply });
    const f = fixture(peer);
    const { core } = f.adapter;
    const supervision = new SessionSupervision();
    const call = { signal: new AbortController().signal };
    const prompt = f.native.capabilities.prompt!;
    assert(prompt.send && prompt.abort);
    const runID = "prompt-correlation";
    let pending: Promise<unknown> | undefined;
    const row = () => f.rows.findLast((row) => row.id === id)!;
    const lamp = () => supervision.session(row(), 0).state;
    const latestUpsert = () =>
      f.sessionReports.flatMap((report) => report.upsert ?? []).at(-1)!;
    const transcriptActivity = () =>
      f.sessionReports.flatMap((report) => report.activity ?? []).at(-1);
    const execution = {
      id: runID,
      kind: "execution",
      label: "Execution",
      title: "Activity fixture",
      startedAt: 110,
    };
    await core.start(f.sink);
    try {
      assertEquals(
        (await core.createSession({
          directory,
          title: execution.title,
        })).id,
        id,
      );
      assertEquals(lamp(), "none");
      assertEquals(latestUpsert().activity?.terminal, undefined);

      f.setNow(110);
      pending = prompt.send({
        id,
        correlation: runID,
        parts: [{ kind: "text", text: "Track this run" }],
      }, call);
      await f.waitFor(() => latestUpsert().activity?.state === "busy");
      assertEquals(lamp(), "working");
      assertEquals(latestUpsert().updated, 110);
      assertEquals(latestUpsert().activity?.work, {
        keys: [runID],
        fresh: true,
        items: [execution],
      });
      assertEquals(supervision.inputs(row()).start, 110);

      f.setNow(120);
      peer.publishPromptUpdate.resolve();
      const updatedExecution = { ...execution, title: "Renamed while running" };
      await f.waitFor(() => latestUpsert().title === updatedExecution.title);
      const busy = { keys: [runID], fresh: true, items: [updatedExecution] };
      assertEquals(latestUpsert().activity?.work, busy);
      assertEquals(row().title, updatedExecution.title);
      assertEquals(lamp(), "working");
      assertEquals(supervision.inputs(row()).start, 110);
      if (!promptWithoutReply) {
        await f.waitFor(() =>
          transcriptActivity()?.reply === `${runID}:assistant`
        );
        assertEquals(transcriptActivity()?.work, busy);
      }

      f.setNow(130);
      if (outcome === "interrupted") await prompt.abort({ id }, call);
      peer.finishPrompt.resolve();
      if (outcome === "failed") {
        await assertRejects(() => pending!, AdapterFailure);
      } else await pending;

      const work = { keys: [], fresh: true, items: [] };
      const terminal = {
        terminal: 130,
        runID,
        outcome,
        origin: "live",
        observedLive: true,
      };
      assertEquals(latestUpsert().updated, 130);
      assertEquals(latestUpsert().activity, {
        session: id,
        state: "idle",
        work,
        terminal,
      });
      assertEquals(
        transcriptActivity(),
        promptWithoutReply ? undefined : {
          session: id,
          state: "ended",
          reply: `${runID}:assistant`,
          at: 130,
          outcome: outcome === "failed"
            ? "error"
            : outcome === "interrupted"
            ? "aborted"
            : "idle",
          work,
          terminal,
        },
      );
      assertEquals(supervision.inputs(row()).work, false);
      assertEquals(
        lamp(),
        outcome === "failed" ? "needsYou" : "finishedUnseen",
      );
      assertEquals(supervision.session(row(), 0).runID, runID);
    } finally {
      await core.stop();
      peer.publishPromptUpdate.resolve();
      peer.finishPrompt.resolve();
      await pending?.catch(() => {});
    }
  });
}

Deno.test("ACP adapter creates, lists, streams, accepts the chosen permission and reopens native history", async () => {
  const peer = fake(), f = fixture(peer);
  const { core } = f.adapter;
  await core.start(f.sink);
  try {
    assertEquals(f.states, ["connecting", "connected"]);
    const session = await core.createSession({ directory });
    assertEquals(session.id, id);
    assertEquals(
      (await core.listSessions({ directory })).items.map((row) => row.id),
      [id],
    );
    assertEquals(await core.identities([id, "opcv2-other"]), [{
      id,
      directory,
    }]);
    assertEquals(
      (await f.adapter.capabilities.models!.listModels(id)).default?.model,
      "fixture-base",
    );
    assertEquals(
      (await f.adapter.capabilities.agents!.listAgents(id))[0].id,
      "ode",
    );
    core.subscriptions(id, 1);
    const call = f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "message",
      parts: [{ kind: "text", text: "Use the fixture tool" }],
    });
    await f.observe((op) => op.op === "permission.upsert");
    const [request] = await f.adapter.capabilities.permissions!.listPermissions(
      id,
    );
    assertEquals(request.options.map((option) => option.id), ["one", "two"]);
    await assertRejects(() =>
      f.adapter.capabilities.permissions!.replyPermission({
        sessionID: id,
        requestID: request.id,
        optionId: "wrong",
      })
    );
    await f.adapter.capabilities.permissions!.replyPermission({
      sessionID: id,
      requestID: request.id,
      optionId: "two",
    });
    assertEquals(await call, { messageID: "message", state: "started" });
    assertEquals(peer.replies, [permissionResponse("two")]);
    assert(
      f.events.some((op) =>
        op.op === "part.upsert" && op.part.kind === "tool" &&
        op.part.call.status === "completed"
      ),
    );
  } finally {
    await core.stop();
  }
  const reopened = fixture(peer);
  await reopened.adapter.core.start(reopened.sink);
  try {
    const page = await reopened.adapter.core.listMessages(id, {});
    assertEquals(page.items.map((item) => item.role), ["user", "assistant"]);
    assertEquals(
      reopened.events.filter((item) => item.op === "message.upsert"),
      [],
    );
    const pending = reopened.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      messageID: "reopened-cancel",
      mode: "normal",
      parts: [{ kind: "text", text: "Wait for cancel" }],
    });
    reopened.adapter.core.subscriptions(id, 1);
    await reopened.observe((op) =>
      op.op === "message.upsert" &&
      op.message.id === "reopened-cancel:assistant"
    );
    await reopened.adapter.capabilities.prompt!.abort(id);
    await pending;
    assert(peer.methods.includes("session/load"));
    assert(peer.methods.includes("session/resume"));
    assert(
      reopened.events.some((op) =>
        op.op === "message.upsert" && op.message.role === "assistant" &&
        op.message.interrupted
      ),
    );
  } finally {
    await reopened.adapter.core.stop();
  }
});

Deno.test("ACP signed-out adapter reports unavailable quietly instead of failing session lists and recovers on sign-in", async () => {
  const peer = fake(true), f = fixture(peer), { core } = f.adapter;
  await core.start(f.sink);
  try {
    assertEquals(f.states, ["connecting", "unavailable"]);
    assertEquals(f.problems, [undefined, {
      code: "provider-auth",
      text: "Sign in to Antigravity in Settings > Providers",
    }]);
    assertEquals(f.errors, []);

    const listed = await core.listSessions({ directory });
    assertEquals(listed.items, []);
    assertEquals(listed.older, null);
    assertEquals(await core.identities([id]), []);
    assertEquals(f.states, ["connecting", "unavailable"]);
    assertEquals(f.errors, []);

    const error = await assertRejects(
      () => core.createSession({ directory }),
      OperationFailure,
    );
    assertEquals(error.code, "provider-auth");
    assertEquals(error.outcome, "rejected");
    assertEquals(error.cause, undefined);
    assertEquals(JSON.stringify(error).includes("ProviderAuthError"), false);
    assertEquals(
      error.facts?.reason,
      "Sign in to Antigravity in Settings > Providers",
    );
    assertEquals(f.states, ["connecting", "unavailable"]);

    // Once signed in, the next session list transitions cleanly back to connected.
    peer.setSignedOut(false);
    assertEquals((await core.listSessions({ directory })).items, []);
    assertEquals(f.states, ["connecting", "unavailable", "connected"]);
    assertEquals(f.problems.at(-1), undefined);
    const created = await core.createSession({ directory });
    assertEquals(created.id, id);
    assertEquals(
      (await core.listSessions({ directory })).items.map((row) => row.id),
      [id],
    );

    // Mid-session auth expiry transitions quietly back to unavailable on listing.
    peer.setSignedOut(true);
    assertEquals((await core.listSessions({ directory })).items, []);
    assertEquals(f.states, [
      "connecting",
      "unavailable",
      "connected",
      "unavailable",
    ]);
    assertEquals(f.problems.at(-1), {
      code: "provider-auth",
      text: "Sign in to Antigravity in Settings > Providers",
    });
    assertEquals(f.errors, []);
  } finally {
    await core.stop();
  }
});

Deno.test("ACP adapter serves identity, list entry, and live history before the first turn persists", async () => {
  const peer = fake(false, { persistOnPrompt: true }),
    f = fixture(peer),
    { core } = f.adapter;
  await core.start(f.sink);
  try {
    const created = await core.createSession({ directory });
    assertEquals(created.id, id);

    // Before first turn persists, session/list omits the session and session/load returns -32002.
    assertEquals(await core.identities([id, "opcv2-other"]), [{
      id,
      directory,
    }]);
    assertEquals(
      (await core.listSessions({ directory })).items.map((row) => row.id),
      [id],
    );
    assertEquals(
      (await core.listSessions({ directory: "/guest/other" })).items,
      [],
    );

    // Fresh empty session must return empty history without spawning a second ACP peer or session/load.
    const emptyPage = await core.listMessages(id, {});
    assertEquals(emptyPage.items, []);
    assertEquals(peer.methods.includes("session/load"), false);
    assertEquals(peer.pipes(), 1);

    // Holding a fresh session must snapshot empty history without spawning a second ACP peer.
    const upsertsBeforeHold = f.upserts.length;
    core.subscriptions(id, 1);
    await f.waitFor(() => f.upserts.length > upsertsBeforeHold);
    assertEquals(f.errors, []);
    assertEquals(peer.methods.includes("session/load"), false);
    assertEquals(peer.pipes(), 1);

    // While the first turn is unpersisted, history comes from the live decoder.
    const call = f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "first-turn",
      parts: [{ kind: "text", text: "Use the fixture tool" }],
    });
    await f.observe((op) => op.op === "permission.upsert");
    const midTurnPage = await core.listMessages(id, {});
    const loadedMidTurn = peer.methods.includes("session/load");
    const pipesMidTurn = peer.pipes();

    const [request] = await f.adapter.capabilities.permissions!.listPermissions(
      id,
    );
    await f.adapter.capabilities.permissions!.replyPermission({
      sessionID: id,
      requestID: request.id,
      optionId: "one",
    });
    assertEquals(await call, { messageID: "first-turn", state: "started" });
    assertEquals(
      midTurnPage.items.map((item) => [item.id, item.role]),
      [["first-turn", "user"], ["first-turn:assistant", "assistant"]],
    );
    assertEquals(midTurnPage.items.map(({ sourceOrder }) => sourceOrder), [
      0,
      1,
    ]);
    assertEquals(loadedMidTurn, false);
    assertEquals(pipesMidTurn, 1);

    // Once the turn persists, session/list returns it once (no duplicate) and session/load replays history.
    assertEquals(
      (await core.listSessions({ directory })).items.map((row) => row.id),
      [id],
    );
    const persistedPage = await core.listMessages(id, {});
    assertEquals(
      persistedPage.items.map((item) => item.role),
      ["user", "assistant"],
    );

    // After persistence was confirmed, a later -32002 indicates a genuinely missing session and must reject.
    peer.setSaved(false);
    await assertRejects(
      () => core.listMessages(id, {}),
      OperationFailure,
    );
  } finally {
    await core.stop();
  }
});

for (const subscribed of [true, false]) {
  const interest = subscribed ? "before the prompt" : "after turn completion";
  Deno.test(`ACP retains a canonical live transcript when subscribing ${interest}`, async function testLiveTranscript() {
    const peer = fake(false, { persistOnPrompt: true }), f = fixture(peer);
    const { core } = f.adapter;
    const promptID = "streamed-prompt", replyID = `${promptID}:assistant`;
    await core.start(f.sink);
    try {
      await core.createSession({ directory });
      if (subscribed) {
        const start = f.upserts.length;
        core.subscriptions(id, 1);
        await f.waitFor(() => f.upserts.length > start);
      }

      await f.adapter.capabilities.prompt!.prompt({
        sessionID: id,
        mode: "normal",
        messageID: promptID,
        parts: [
          { kind: "text", text: streamedPrompt },
          { kind: "text", text: "" },
          {
            kind: "file",
            source: "upload",
            name: "fixture.png",
            mime: "image/png",
            dataBase64: "eA==",
          },
        ],
      });

      const published = f.events.filter((event) =>
        event.op === "message.upsert"
      );
      if (!subscribed) {
        assertEquals(published, []);
        const start = f.upserts.length;
        core.subscriptions(id, 1);
        await f.waitFor(() => f.upserts.length > start);
      }
      assertEquals(f.diagnostics, []);
      assertEquals(f.invalidations, []);

      const users = f.retained.flatMap(function retainedUser(event) {
        return event.op === "message.upsert" && event.message.id === promptID
          ? [event.message]
          : [];
      });
      assertEquals(users.length, 1);
      const [user] = users;
      assertEquals(user.role, "user");
      assertEquals(user.parts.map((part) => [part.id, part.kind]), [
        [`${promptID}:input:0`, "text"],
        [`${promptID}:input:2`, "file"],
      ]);
      const [input, image] = user.parts;
      assert(input.kind === "text" && image.kind === "file");
      assertEquals(input.blocks, literalBlocks(streamedPrompt));
      assertEquals([image.name, image.mime], ["Image", "image/png"]);

      const terminal = f.retained.findLast((event) =>
        event.op === "message.upsert" && event.message.id === replyID
      );
      assert(terminal?.op === "message.upsert");
      assert(terminal.message.role === "assistant");
      assertEquals(terminal.message.time.completed, 100);
      const [reasoning, text] = terminal.message.parts;
      assert(reasoning?.kind === "reasoning" && text?.kind === "text");
      assertEquals(reasoning.time.end, 100);
      assertEquals(reasoning.blocks, literalBlocks("Checking the fixture"));
      assertEquals(text.blocks, literalBlocks("Fixture complete"));
      assertEquals([reasoning.stream, text.stream], [undefined, undefined]);
      if (subscribed) {
        const visible = published.findLast((op) => op.message.id === replyID);
        assertEquals(visible?.message, terminal.message);
      }

      const final = f.reports.findIndex((packet) => packet.final?.length);
      const complete = f.reports.findIndex((packet) =>
        packet.upsert?.messages?.some((message) =>
          message.id === replyID && message.terminal
        )
      );
      assert(final >= 0 && final < complete);
      assertEquals(f.reports[final].ended?.length, 2);
    } finally {
      await core.stop();
    }
  });
}

function literalBlocks(text: string) {
  return [{ b: "paragraph" as const, inline: [{ i: "text" as const, text }] }];
}

Deno.test("ACP history overlays the second live turn onto persisted replay", async function testLiveOverlay() {
  const peer = fake(false, { persistOnPrompt: true, replayLiveUser: true });
  const f = fixture(peer);
  const { core } = f.adapter;
  await core.start(f.sink);
  try {
    await core.createSession({ directory });
    core.subscriptions(id, 1);
    const prompt = f.adapter.capabilities.prompt!;
    await prompt.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "persisted-turn",
      parts: [{ kind: "text", text: "No tool" }],
    });
    const replayed = (await core.listMessages(id, {})).items;
    assertEquals(replayed.length, 2);
    const historicalReply = replayed[1];
    assert(historicalReply.role === "assistant");
    assertEquals(historicalReply.model, undefined);

    const pending = prompt.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "second-turn",
      parts: [{ kind: "text", text: "Wait for cancel" }],
    });
    await f.observe((event) =>
      event.op === "message.upsert" &&
      event.message.id === "second-turn:assistant"
    );
    const pipesBeforeRead = peer.pipes();
    const live = await core.listMessages(id, {});
    const pipesAfterRead = peer.pipes();
    await prompt.abort(id);
    await pending;
    await prompt.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "third-turn",
      parts: [{ kind: "text", text: "No tool" }],
    });

    assertEquals(pipesAfterRead, pipesBeforeRead + 1);
    assertEquals(live.items.map((message) => message.id), [
      ...replayed.map((message) => message.id),
      "second-turn",
      "second-turn:assistant",
    ]);
    assert(live.items.at(-2)!.time.created > 0);
    const reply = live.items.at(-1);
    assert(reply?.role === "assistant");
    assertEquals(reply.model, {
      provider: "antigravity",
      model: "fixture-base",
    });
    assertEquals(reply.replyTo, "second-turn");
    assertEquals(live.items.map(({ sourceOrder }) => sourceOrder), [
      0,
      1,
      2,
      3,
    ]);
    assertEquals(
      f.events.flatMap((event) =>
        event.op === "message.upsert" && event.message.id === "third-turn"
          ? [event.message.sourceOrder]
          : []
      ),
      [4],
    );
    assertEquals(live.recovering, []);
    assertEquals(f.diagnostics, []);
    assertEquals(f.invalidations, []);
  } finally {
    await core.stop();
  }
});

Deno.test("ACP replay before catalog arrival stays unattributed on repeated reads and stale selections allow explicit replacement", async () => {
  const peer = fake(false, {
    initialModel: "retired-model",
    extraSessions: [{ sessionId: ids.decode(id), cwd: directory }],
    beforeRequest: async (method, params, server) => {
      if (method !== "session/load") return;
      await server.notify({
        sessionId: params.sessionId,
        update: updateText("agent_message_chunk", "Historical reply"),
      });
    },
  });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    for (let read = 0; read < 2; read++) {
      const page = await f.adapter.core.listMessages(id, {});
      const reply = page.items[0];
      assert(reply.role === "assistant");
      assertEquals(reply.model, undefined);
    }
    const session = await f.adapter.core.getSession(id);
    assertEquals(session.selection?.model, {
      provider: "antigravity",
      model: "retired-model",
    });
    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      messageID: "replacement-turn",
      mode: "normal",
      model: { provider: "antigravity", model: "fixture-base" },
      selectionEdits: ["model"],
      parts: [{ kind: "text", text: "No tool" }],
    });
    assertEquals(peer.configCalls, [{
      configId: "selected-model",
      value: "fixture-base",
    }]);
    assertEquals((await f.adapter.core.getSession(id)).selection?.model, {
      provider: "antigravity",
      model: "fixture-base",
    });
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("ACP keeps timestamp-free replay in native order across pages", async () => {
  const nativeID = ids.decode(id);
  const turnCount = 21;
  const peer = fake(false, {
    extraSessions: [{ sessionId: nativeID, cwd: directory }],
    async beforeRequest(method, params, server) {
      if (method !== "session/load") return;
      for (let turn = 0; turn < turnCount; turn++) {
        await server.notify({
          sessionId: params.sessionId,
          update: updateText("user_message_chunk", `Prompt ${turn}`),
        });
        await server.notify({
          sessionId: params.sessionId,
          update: updateText("agent_message_chunk", `Reply ${turn}`),
        });
      }
    },
  });
  const f = fixture(peer), { core } = f.adapter;
  await core.start(f.sink);
  try {
    let page = await core.listMessages(id, {});
    const messages = [...page.items];
    while (page.older !== null) {
      page = await core.listMessages(id, { before: page.older });
      messages.unshift(...page.items);
    }
    const users = messages.filter(({ role }) => role === "user");
    assertEquals(
      users.map(({ id }) => id),
      Array.from({ length: turnCount }, (_, turn) => `acp:${turn * 2}:user`),
    );
    assert(messages.every(({ time }) => time.created === 0));
    assertEquals(
      messages.map(({ sourceOrder }) => sourceOrder),
      Array.from({ length: turnCount * 2 }, (_, order) => order),
    );
  } finally {
    await core.stop();
  }
});

Deno.test("ACP replay exposes native numeric and ISO creation times on the message page", async () => {
  const peer = fake(false, { persistOnPrompt: true, replayTimestamps: true });
  const f = fixture(peer);
  const { core } = f.adapter;
  await core.start(f.sink);
  try {
    await core.createSession({ directory });
    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "persisted-turn",
      parts: [{ kind: "text", text: "No tool" }],
    });
    const replay = await core.listMessages(id, {});
    assertEquals(replay.items.map(({ time }) => time.created), [
      1000,
      Date.parse("2026-12-21T02:00:00Z"),
    ]);
  } finally {
    await core.stop();
  }
});

Deno.test("ACP timestamp extraction prefers timestamp and keeps an honest fallback", () => {
  const iso = "2026-12-21T02:00:00Z";
  const at = Date.parse(iso);
  assertEquals(acpUpdateTimestamp({ timestamp: at, createdAt: 40 }, 0), at);
  assertEquals(acpUpdateTimestamp({ timestamp: iso }, 0), at);
  assertEquals(acpUpdateTimestamp({ timestamp: "0", createdAt: at }, 0), at);
  for (const timestamp of [NaN, Infinity, Number.MAX_VALUE, 0, -5, "", {}]) {
    assertEquals(acpUpdateTimestamp({ timestamp, createdAt: iso }, 0), at);
  }
  assertEquals(acpUpdateTimestamp({}, 0), 0);
  assertEquals(acpUpdateTimestamp({ createdAt: "invalid" }, 50), 50);
});

Deno.test("ACP preserves completed history on the first read during turn two", async function testFirstHistoryReadDuringSecondTurn() {
  const peer = fake(false, { persistOnPrompt: true }), f = fixture(peer);
  const { core } = f.adapter;
  const prompt = f.adapter.capabilities.prompt!;
  await core.start(f.sink);
  try {
    await core.createSession({ directory });
    const afterCreate = peer.methods.length;
    core.subscriptions(id, 1);
    const first = prompt.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "first-turn",
      parts: [{ kind: "text", text: "Use the fixture tool" }],
    });
    await f.observe((event) => event.op === "permission.upsert");
    const permissions = f.adapter.capabilities.permissions!;
    const [request] = await permissions.listPermissions(id);
    await permissions.replyPermission({
      sessionID: id,
      requestID: request.id,
      optionId: "one",
    });
    await first;

    const second = prompt.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "second-turn",
      parts: [{ kind: "text", text: "Wait for cancel" }],
    });
    await f.observe((event) =>
      event.op === "message.upsert" &&
      event.message.id === "second-turn:assistant"
    );
    const beforeRead = peer.methods.slice(afterCreate);
    const live = await core.listMessages(id, {});
    await prompt.abort(id);
    await second;

    assertEquals(
      beforeRead.filter((method) =>
        method === "session/list" || method === "session/load"
      ),
      [],
    );
    assertEquals(live.items.map(({ role }) => role), [
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const [completedUser, completedReply, liveUser, liveReply] = live.items;
    const [completedInput] = completedUser.parts;
    assert(completedInput.kind === "text");
    assertEquals(completedInput.blocks, literalBlocks("Use the fixture tool"));
    assert(completedReply.role === "assistant" && completedReply.terminal);
    assertEquals(liveUser.id, "second-turn");
    assert(liveReply.role === "assistant" && !liveReply.terminal);
    assertEquals(liveReply.replyTo, liveUser.id);
  } finally {
    await core.stop();
  }
});

Deno.test("ACP reports exact absence and continues a hydration batch", async function testAbsentHydration() {
  const f = fixture(fake()), { core } = f.adapter;
  const missing = ids.encode("missing-session");
  await core.start(f.sink);
  try {
    await core.createSession({ directory });
    const error = await assertRejects(
      () =>
        f.native.sessions.get({ id: missing, purpose: "hydrate" }, {
          signal: new AbortController().signal,
        }),
      AdapterFailure,
    );
    assertEquals(error.code, "session");
    assertEquals(error.outcome, "rejected");
    assertEquals(error.facts, { sessionAbsent: true });
    const start = f.upserts.length;
    await core.hydrate!([missing, id]);
    assertEquals(f.upserts.slice(start), [id]);
    assertEquals(f.diagnostics, []);
  } finally {
    await core.stop();
  }
});

Deno.test("ACP rejects a numeric session cursor instead of reporting absence", async function testInvalidNativeCursor() {
  const f = fixture(fake(false, { nextCursor: 123 }));
  await f.adapter.core.start(f.sink);
  try {
    await assertRejects(
      () =>
        f.native.sessions.get({ id, purpose: "hydrate" }, {
          signal: new AbortController().signal,
        }),
      Error,
      "Invalid ACP session cursor",
    );
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("content and tool mapping preserve native text, media and partial status", () => {
  const image = {
    kind: "file",
    source: "upload",
    name: "a",
    mime: "image/png",
    dataBase64: "eA==",
  } as const;
  assertEquals(promptBlocks([{ kind: "text", text: "hello" }, image], true), [
    { type: "text", text: "hello" },
    { type: "image", mimeType: "image/png", data: "eA==" },
  ]);
  assertThrows(() => promptBlocks([image], false));
  const first = toolUpdate({
    toolCallId: "call",
    title: "Read",
    status: "in_progress",
  });
  assertEquals(first?.status, "running");
  const last = toolUpdate({
    toolCallId: "call",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "done" } }],
  }, first);
  assertEquals([last?.title, last?.status, last?.output], [
    "Read",
    "completed",
    "done",
  ]);
});

Deno.test("ACP tool snapshots preserve input, output and location across partial updates", () => {
  const initial = toolUpdate({
    toolCallId: "read-1",
    title: "read_file",
    name: "read_file",
    rawInput: { path: "README.md" },
    locations: [{ path: "README.md", line: 4 }, { path: "other.md" }],
  });
  assertEquals(initial?.input, '{"path":"README.md"}');
  assertEquals(initial?.summary, "README.md");
  const result = toolUpdate({
    toolCallId: "read-1",
    status: "completed",
    content: [{ type: "terminal", terminalId: "term" }],
    rawOutput: { result: "text" },
  }, initial);
  assertEquals(result?.input, initial?.input);
  assertEquals(result?.summary, initial?.summary);
  assertEquals(result?.output, '{"result":"text"}');

  const textResult = toolUpdate({
    toolCallId: "read-1",
    title: "Read the project guide",
    content: [{ type: "content", content: { type: "text", text: "guide" } }],
    rawOutput: "raw",
    locations: [{ path: "guide.md" }],
  }, result);
  assertEquals(textResult?.summary, "Read the project guide");
  assertEquals(textResult?.output, "guide");
  const partial = toolUpdate({ toolCallId: "read-1", content: [] }, textResult);
  assertEquals(partial, textResult);
  assertEquals(
    toolUpdate({
      toolCallId: "unnamed",
      title: "run_command",
      name: "run_command",
    }, toolUpdate({ toolCallId: "unnamed" }))?.summary,
    "run_command",
  );
});

Deno.test("ACP bounds raw tool payloads and marks clipped output", () => {
  const call = toolUpdate({
    toolCallId: "long",
    locations: [{ path: "file.txt" }],
    rawInput: { long: "a".repeat(20 * 1024) },
    rawOutput: "b".repeat(70 * 1024),
  });
  assertEquals(call?.summary, "file.txt");
  assertEquals(call?.input?.length, 16 * 1024);
  assertEquals(call?.output, "b".repeat(64 * 1024));
  assertEquals(call?.outputTruncated, true);
  assertEquals(
    toolUpdate({ toolCallId: "long" }, call)?.outputTruncated,
    true,
  );
});

Deno.test("ACP directory catalog helpers merge, serialize, parse, compare, and mark primary modes", () => {
  const full = configCatalog({ configOptions: nativeConfig });
  assertEquals(directoryAgentCatalog(full), [{
    id: "ode",
    name: "Ode",
    description: undefined,
    primary: true,
    mention: false,
  }]);
  const modelOnly = configCatalog({ configOptions: [nativeConfig[0]] });
  const modeOnly = configCatalog({ configOptions: [nativeConfig[1]] });
  const merged = mergeConfigCatalog(modelOnly, modeOnly);
  assert(configCatalogEqual(merged, full));
  const roundTripped = parseConfigCatalog(serializeConfigCatalog(merged));
  assert(configCatalogEqual(roundTripped, full));
  assertEquals(parseConfigCatalog(null), undefined);
  assertEquals(
    parseConfigCatalog({ model: { configId: "x", values: [] } }),
    undefined,
  );
});

Deno.test("ACP CLI model parser trims TSV, skips malformed rows, and keeps the first name per ID", () => {
  const stdout = [
    "",
    "Loading models...",
    " \tMissing ID",
    "missing-name\t ",
    "extra\tcolumn\tignored",
    " first\t First model \r",
    "first\tDuplicate",
    "second\tSecond model",
  ].join("\n");
  const values = [
    { id: "first", name: "First model" },
    { id: "second", name: "Second model" },
  ];
  assertEquals(parseCliModels(stdout, "native-option", "second"), {
    model: { configId: "native-option", selected: "second", values },
    mode: undefined,
  });
  assertEquals(parseCliModels(stdout, undefined, "missing"), {
    model: { configId: "model", selected: "missing", values },
    mode: undefined,
  });
  assertEquals(parseCliModels("\nNot signed in\r\n\t\n"), undefined);
});

Deno.test("ACP CLI model merge preserves native controls and unavailable selections", () => {
  const previous = configCatalog({ configOptions: nativeConfig });
  const fresh = parseCliModels(
    "fixture-base\tRenamed model\nnew\tNew model\n",
  )!;
  assertEquals(mergeCliModels(undefined, fresh), fresh);
  assertEquals(mergeCliModels(previous, fresh), {
    model: {
      configId: "selected-model",
      selected: "fixture-base",
      values: fresh.model!.values,
    },
    mode: previous.mode,
    variantsByModel: { "fixture-base": [] },
  });
  const replacement = parseCliModels("new\tNew model\n")!;
  assertEquals(mergeCliModels(previous, replacement), {
    model: {
      configId: "selected-model",
      selected: "fixture-base",
      values: replacement.model!.values,
    },
    mode: previous.mode,
  });
});

Deno.test("ACP catalogs.directory serves cached configOptions from storage without session/new probes and retains capability across updates", async () => {
  const store = memoryStorage();
  const peer = fake();
  const first = fixture(peer, store.storage);
  await first.adapter.core.start(first.sink);
  const controller = new AbortController();
  const updates: unknown[] = [];
  try {
    const catalogs = first.adapter.capabilities.catalogs;
    assert(catalogs, "Expected hosted directory catalogs capability");
    const initial = await catalogs.watch(
      directory,
      (value) => updates.push(value),
      controller.signal,
    );
    await catalogs.demand(
      directory,
      { kinds: ["models", "agents"], intent: "consumer" },
      controller.signal,
    );
    await catalogs.refresh(directory, controller.signal, ["models"]);
    assertEquals(peer.methods.includes("session/new"), false);
    assertEquals(initial.values.models?.state, "digesting");
    assertEquals(initial.values.models?.value, undefined);
    assertEquals(initial.values.agents?.state, "ready");
    assertEquals(initial.values.agents?.value, []);

    // Creating a real session observes configOptions, updates watched catalogs, persists to storage, and retains catalogs.directory.
    await first.adapter.core.createSession({ directory });
    assertEquals(
      peer.methods.filter((method) => method === "session/new").length,
      1,
    );
    assert(
      first.adapter.capabilities.catalogs,
      "catalogs.directory retained after status.capabilities update",
    );
    await first.adapter.capabilities.catalogs.refresh(
      directory,
      controller.signal,
      ["models", "agents"],
    );
    const afterCreate = await first.adapter.capabilities.catalogs.watch(
      directory,
      () => {},
      controller.signal,
    );
    // A failed refresh keeps cached choices, but is not a successful probe.
    assertEquals(afterCreate.values.models?.state, "unavailable");
    assertEquals(
      afterCreate.values.models?.value?.providers[0]?.models.map((m) => m.id),
      ["fixture-base"],
    );
    assertEquals(afterCreate.values.agents?.state, "ready");
    assertEquals(
      afterCreate.values.agents?.value?.map((a) => ({
        id: a.id,
        primary: a.primary,
      })),
      [{ id: "ode", primary: true }],
    );
    assert(store.entries.size > 0, "Expected catalog saved to Context.storage");
  } finally {
    controller.abort();
    await first.adapter.core.stop();
  }

  // Fresh adapter instance hydrates persisted catalog from Context.storage with zero session/new calls.
  const secondPeer = fake();
  const second = fixture(secondPeer, store.storage);
  await second.adapter.core.start(second.sink);
  const secondController = new AbortController();
  try {
    const hydrated = await second.adapter.capabilities.catalogs!.watch(
      directory,
      () => {},
      secondController.signal,
    );
    assertEquals(secondPeer.methods.includes("session/new"), false);
    assertEquals(hydrated.values.models?.state, "ready");
    assertEquals(
      hydrated.values.models?.value?.providers[0]?.models.map((m) => m.id),
      ["fixture-base"],
    );
    assertEquals(hydrated.values.agents?.value?.[0]?.primary, true);
  } finally {
    secondController.abort();
    await second.adapter.core.stop();
  }
});

type HostedCatalogs = NonNullable<
  ReturnType<typeof fixture>["adapter"]["capabilities"]["catalogs"]
>;
type DirectoryCatalog = Awaited<ReturnType<HostedCatalogs["watch"]>>;

function directoryModelIDs(value: DirectoryCatalog): string[] {
  return value.values.models?.value?.providers.flatMap((provider) =>
    provider.models.map((model) => model.id)
  ) ?? [];
}

Deno.test("ACP discovers draft models before the first native session and shares the in-flight CLI read", async () => {
  const peer = fake(), store = memoryStorage();
  const stdout = Promise.withResolvers<string>();
  const cli = cliProcess(() => stdout.promise);
  const f = fixture(peer, store.storage, cli.process);
  const controller = new AbortController();
  await f.adapter.core.start(f.sink);
  try {
    const catalogs = f.adapter.capabilities.catalogs!;
    const updated = Promise.withResolvers<DirectoryCatalog>();
    const initial = await catalogs.watch(directory, (value) => {
      if (directoryModelIDs(value).length) updated.resolve(value);
    }, controller.signal);
    assertEquals(directoryModelIDs(initial), []);
    assertEquals(cli.calls, [["python3", "-c", "models", home]]);

    const abandoned = new AbortController();
    const cancelled = assertRejects(
      () => catalogs.refresh(directory, abandoned.signal, ["models"]),
      DOMException,
    );
    await Promise.resolve();
    abandoned.abort();
    await cancelled;

    const demand = catalogs.demand(
      directory,
      { kinds: ["models"], intent: "consumer" },
      controller.signal,
    );
    const refresh = catalogs.refresh(directory, controller.signal, ["models"]);
    stdout.resolve("fixture-base\tFixture model\nfixture-new\tNew model\n");
    await Promise.all([demand, refresh]);
    assertEquals(cli.calls.length, 1);
    assertEquals(directoryModelIDs(await updated.promise), [
      "fixture-base",
      "fixture-new",
    ]);
    assertEquals(
      decodeStorageRecord(store.entries.get("catalogs.directory.config")),
      {
        model: {
          configId: "model",
          values: [
            { id: "fixture-base", name: "Fixture model" },
            { id: "fixture-new", name: "New model" },
          ],
        },
      },
    );
    assertEquals(peer.methods, ["initialize", "session/list"]);
  } finally {
    stdout.resolve("");
    controller.abort();
    await f.adapter.core.stop();
  }
});

Deno.test("ACP consumer demand discovers models without a watch", async () => {
  const peer = fake(), store = memoryStorage();
  const cli = cliProcess(() => "fixture-base\tFixture model\n");
  const f = fixture(peer, store.storage, cli.process);
  await f.adapter.core.start(f.sink);
  try {
    await f.adapter.capabilities.catalogs!.demand(directory, {
      kinds: ["models"],
      intent: "consumer",
    });
    assertEquals(cli.calls, [["python3", "-c", "models", home]]);
    assertEquals(
      decodeStorageRecord(store.entries.get("catalogs.directory.config")),
      {
        model: {
          configId: "model",
          values: [{ id: "fixture-base", name: "Fixture model" }],
        },
      },
    );
    assertEquals(peer.methods, ["initialize", "session/list"]);
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("ACP refresh replaces cached free-tier models and publishes all 14 Team Standard choices", async () => {
  const free = {
    id: "gemini-4-hydrogen-high",
    name: "Gemini 4 Hydrogen (High)",
  };
  const mode = {
    configId: "selected-mode",
    selected: "ode",
    values: [{ id: "ode", name: "Ode" }],
  };
  const cached = {
    configId: "selected-model",
    selected: free.id,
    values: [free],
  };
  const key = "catalogs.directory.config";
  const store = memoryStorage(new Map([[key, { model: cached, mode }]]));
  const models = [
    free,
    { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
    { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `team-fixture-${i + 1}`,
      name: `Team fixture ${i + 1}`,
    })),
  ];
  const cli = cliProcess(() =>
    models.map(({ id, name }) => `${id}\t${name}\n`).join("")
  );
  const peer = fake(), f = fixture(peer, store.storage, cli.process);
  const controller = new AbortController();
  await f.adapter.core.start(f.sink);
  try {
    const catalogs = f.adapter.capabilities.catalogs!;
    const updated = Promise.withResolvers<DirectoryCatalog>();
    const initial = await catalogs.watch(directory, (value) => {
      if (directoryModelIDs(value).length > 1) updated.resolve(value);
    }, controller.signal);
    assertEquals(directoryModelIDs(initial), ["gemini-4-hydrogen"]);
    assertEquals(cli.calls, []);

    await catalogs.refresh(directory, controller.signal, ["models"]);
    assertEquals(cli.calls, [["python3", "-c", "models", home]]);
    const expectedFolded = [
      { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { id: "gemini-4-neon", name: "Gemini 4 Neon" },
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `team-fixture-${i + 1}`,
        name: `Team fixture ${i + 1}`,
      })),
    ];
    assertEquals(decodeStorageRecord(store.entries.get(key)), {
      model: {
        configId: "selected-model",
        values: expectedFolded,
      },
      mode: { configId: mode.configId, values: mode.values },
      thoughtLevel: {
        configId: "thought_level",
        values: [{ id: "high", name: "high" }],
      },
      variantsByModel: {
        "gemini-4-carbon": ["medium"],
        "gemini-4-hydrogen": ["high"],
        "gemini-4-neon": ["high"],
      },
    });
    const latest = await updated.promise;
    assertEquals(directoryModelIDs(latest), expectedFolded.map(({ id }) => id));
    assertEquals(latest.values.agents?.value, initial.values.agents?.value);
    assertEquals(peer.methods, ["initialize", "session/list"]);
  } finally {
    controller.abort();
    await f.adapter.core.stop();
  }
});

Deno.test("ACP catalogs.directory reports quiet unavailable when signed out and fetches models on sign-in", async () => {
  const peer = fake(true);
  const cli = cliProcess(() => "fixture-base\tFixture model\n");
  const f = fixture(peer, undefined, cli.process);
  await f.adapter.core.start(f.sink);
  const controller = new AbortController();
  try {
    const signedOut = await f.adapter.capabilities.catalogs!.watch(
      directory,
      () => {},
      controller.signal,
    );
    assertEquals(signedOut.values.models?.state, "unavailable");
    assertEquals(signedOut.values.models?.failure, undefined);
    assertEquals(signedOut.values.agents?.state, "unavailable");
    assertEquals(signedOut.values.agents?.failure, undefined);
    assertEquals(f.errors, []);
    assertEquals(peer.methods.includes("session/new"), false);
    assertEquals(cli.calls, []);

    peer.setSignedOut(false);
    await f.adapter.core.listSessions({ directory });
    assertEquals(cli.calls, [["python3", "-c", "models", home]]);
    await f.adapter.capabilities.catalogs!.demand(
      directory,
      { kinds: ["models"], intent: "consumer" },
      controller.signal,
    );
    const signedIn = await f.adapter.capabilities.catalogs!.watch(
      directory,
      () => {},
      controller.signal,
    );
    assertEquals(signedIn.values.models?.state, "ready");
    assertEquals(directoryModelIDs(signedIn), ["fixture-base"]);
    assertEquals(signedIn.values.agents?.state, "ready");
    assertEquals(cli.calls.length, 1);
    assertEquals(peer.methods.includes("session/new"), false);
    assertEquals(f.errors, []);
  } finally {
    controller.abort();
    await f.adapter.core.stop();
  }
});

Deno.test("ACP adapter honors selectionEdits and skips unedited composer fields", async () => {
  const peer = fake(false, { extraModels: ["fixture-next"] });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    await f.adapter.core.createSession({ directory });
    // Full composer payload with selectionEdits: [] never calls session/set_config_option,
    // even when stale/different values are carried in selection.
    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "msg-unedited",
      agent: "stale-agent",
      model: { provider: "antigravity", model: "fixture-next" },
      selectionEdits: [],
      parts: [{ kind: "text", text: "No tool" }],
    });
    assertEquals(peer.configCalls, []);

    // Explicit model edit calls session/set_config_option for model only.
    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "msg-edited",
      agent: "stale-agent",
      model: { provider: "antigravity", model: "fixture-next" },
      selectionEdits: ["model"],
      parts: [{ kind: "text", text: "No tool" }],
    });
    assertEquals(peer.configCalls, [
      { configId: "selected-model", value: "fixture-next" },
    ]);
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("ACP adapter applies mode, model, and thought_level in canonical order and exposes variants", async () => {
  const peer = fake(false, {
    extraModels: [
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-pro-orchestrator",
    ],
    extraModes: ["plan"],
    initialModel: "gemini-4-carbon",
    thoughtLevelsByModel: {
      "gemini-4-carbon": { default: "medium", values: ["low", "medium"] },
      "gemini-4-neon": {
        default: "medium",
        values: ["low", "medium", "high", "xhigh"],
      },
    },
  });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    await f.adapter.core.createSession({ directory });
    const initialModels = await f.adapter.capabilities.models!.listModels(id);
    assertEquals(initialModels.defaultVariant, "medium");
    const carbon = initialModels.providers[0].models.find((m) =>
      m.id === "gemini-4-carbon"
    );
    assertEquals(carbon?.variants, ["low", "medium"]);

    // Switching mode + model + thought_level ("xhigh", only offered on gemini-4-neon)
    // must send mode -> model -> thought_level in order, validating thought_level against post-model configOptions.
    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "msg-ordered",
      agent: "plan",
      model: { provider: "antigravity", model: "gemini-4-neon" },
      variant: "xhigh",
      selectionEdits: ["agent", "model", "variant"],
      parts: [{ kind: "text", text: "No tool" }],
    });
    assertEquals(peer.configCalls, [
      { configId: "selected-mode", value: "plan" },
      { configId: "selected-model", value: "gemini-4-neon" },
      { configId: "thought_level", value: "xhigh" },
    ]);

    const afterNeon = await f.adapter.capabilities.models!.listModels(id);
    assertEquals(afterNeon.defaultVariant, "xhigh");
    assertEquals(
      afterNeon.providers[0].models.find((m) => m.id === "gemini-4-neon")
        ?.variants,
      ["low", "medium", "high", "xhigh"],
    );
    assertEquals(
      afterNeon.providers[0].models.find((m) => m.id === "gemini-4-carbon")
        ?.variants,
      ["low", "medium"],
    );
    const sessionAfterNeon = await f.adapter.core.getSession(id);
    assertEquals(sessionAfterNeon.selection?.variant, "xhigh");
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("ACP adapter splits compatibility combined model IDs into model then thought_level writes", async () => {
  const peer = fake(false, {
    extraModels: ["gemini-4-neon"],
    thoughtLevelsByModel: {
      "gemini-4-neon": {
        default: "medium",
        values: ["low", "medium", "high", "xhigh"],
      },
    },
  });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    await f.adapter.core.createSession({ directory });
    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "msg-compat",
      model: { provider: "antigravity", model: "gemini-4-neon-high" },
      selectionEdits: ["model"],
      parts: [{ kind: "text", text: "No tool" }],
    });
    assertEquals(peer.configCalls, [
      { configId: "selected-model", value: "gemini-4-neon" },
      { configId: "thought_level", value: "high" },
    ]);
    const sessionAfter = await f.adapter.core.getSession(id);
    assertEquals(sessionAfter.selection?.model, {
      provider: "antigravity",
      model: "gemini-4-neon",
    });
    assertEquals(sessionAfter.selection?.variant, "high");
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("ACP adapter keeps the new model's thought level when the requested variant is unavailable", async () => {
  const peer = fake(false, {
    extraModels: ["gemini-4-neon", "gemini-pro-orchestrator"],
    initialModel: "gemini-4-neon",
    thoughtLevelsByModel: {
      "gemini-4-neon": {
        default: "high",
        values: ["low", "medium", "high", "xhigh"],
      },
    },
  });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    await f.adapter.core.createSession({ directory });

    // Switching to a model without thought_level while carrying stale inherited variant drops the variant cleanly.
    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "msg-orchestrator",
      model: { provider: "antigravity", model: "gemini-pro-orchestrator" },
      variant: "high",
      selectionEdits: ["model"],
      parts: [{ kind: "text", text: "No tool" }],
    });
    assertEquals(peer.configCalls, [
      { configId: "selected-model", value: "gemini-pro-orchestrator" },
    ]);
    const afterOrch = await f.adapter.core.getSession(id);
    assertEquals(afterOrch.selection?.variant, undefined);
    const modelsAfterOrch = await f.adapter.capabilities.models!.listModels(id);
    assertEquals(modelsAfterOrch.defaultVariant, undefined);
    assertEquals(
      modelsAfterOrch.providers[0].models.find((m) =>
        m.id === "gemini-pro-orchestrator"
      )?.variants,
      [],
    );
    assertEquals(
      modelsAfterOrch.providers[0].models.find((m) => m.id === "gemini-4-neon")
        ?.variants,
      ["low", "medium", "high", "xhigh"],
    );

    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "msg-explicit-unsupported",
      model: { provider: "antigravity", model: "gemini-pro-orchestrator" },
      variant: "high",
      selectionEdits: ["variant"],
      parts: [{ kind: "text", text: "No tool" }],
    });
    assertEquals(
      (await f.adapter.core.getSession(id)).selection?.variant,
      undefined,
    );

    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "msg-unknown-variant",
      model: { provider: "antigravity", model: "gemini-4-neon" },
      variant: "ultra",
      selectionEdits: ["model", "variant"],
      parts: [{ kind: "text", text: "No tool" }],
    });
    const afterUnknown = (await f.adapter.core.getSession(id)).selection;
    assertEquals(afterUnknown?.model?.model, "gemini-4-neon");
    assertEquals(afterUnknown?.variant, "high");
    assertEquals(peer.configCalls.at(-1), {
      configId: "selected-model",
      value: "gemini-4-neon",
    });
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("ACP adapter keeps the confirmed thought level when the agent ignores a write", async () => {
  const peer = fake(false, {
    extraModels: ["gemini-4-neon"],
    initialModel: "gemini-4-neon",
    thoughtLevelsByModel: {
      "gemini-4-neon": {
        default: "medium",
        values: ["low", "medium", "high"],
      },
    },
    rejectThoughtLevel: true,
  });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    await f.adapter.core.createSession({ directory });
    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "msg-silent-reject",
      variant: "high",
      selectionEdits: ["variant"],
      parts: [{ kind: "text", text: "No tool" }],
    });
    assert(peer.methods.includes("session/prompt"));
    assertEquals(
      (await f.adapter.core.getSession(id)).selection?.variant,
      "medium",
    );
  } finally {
    await f.adapter.core.stop();
  }
});

Deno.test("ACP adapter normalizes stale cached flat combined model IDs on startup", async () => {
  const key = "catalogs.directory.config";
  const store = memoryStorage(
    new Map([[key, {
      model: {
        configId: "model",
        selected: "gemini-4-neon-high",
        values: [
          { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (Extra)" },
          { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
    }]]),
  );
  const peer = fake();
  const f = fixture(peer, store.storage);
  const controller = new AbortController();
  await f.adapter.core.start(f.sink);
  try {
    const watched = await f.adapter.capabilities.catalogs!.watch(
      directory,
      () => {},
      controller.signal,
    );
    assertEquals(directoryModelIDs(watched), [
      "gemini-4-neon",
      "gemini-pro-orchestrator-neon",
    ]);
    const providerModels = watched.values.models?.value?.providers[0]?.models;
    assertEquals(
      providerModels?.find((m) => m.id === "gemini-4-neon")?.variants,
      ["low", "high", "xhigh"],
    );
    assertEquals(
      providerModels?.find((m) => m.id === "gemini-pro-orchestrator-neon")
        ?.variants,
      [],
    );
    assertEquals(watched.values.models?.value?.defaultVariant, undefined);
  } finally {
    controller.abort();
    await f.adapter.core.stop();
  }
});

Deno.test("acpSessionFact projects idle, busy, error-ended, and lastTerminal uniformly", () => {
  const base = {
    id,
    workspace: { kind: "directory" as const, path: directory },
    title: "ACP session",
    created: 1,
    updated: 10,
  };
  const idle = acpSessionFact({
    value: base,
    lastTerminal: { at: 10, runID: "run-1", outcome: "succeeded" },
  });
  assertEquals(idle.activityAuthority, "current");
  assertEquals(idle.activity?.state, "idle");
  assertEquals(idle.activity?.terminal?.terminal, 10);
  assertEquals(idle.activity?.terminal?.runID, "run-1");

  const busy = acpSessionFact({
    value: base,
    activeRun: { id: "run-2", startedAt: 20 },
    lastTerminal: { at: 10, runID: "run-1", outcome: "succeeded" },
    failure: {
      revision: 1,
      observations: [{ id: "o1", source: "event", message: "old error" }],
    },
  });
  assertEquals(busy.activityAuthority, "current");
  assertEquals(busy.activity?.state, "busy");
  assertEquals(busy.activity?.work?.keys, ["run-2"]);
  assertEquals(busy.activity?.terminal, undefined);

  const errored = acpSessionFact({
    value: base,
    failure: {
      revision: 2,
      observations: [{ id: "o2", source: "event", message: "Model error" }],
    },
    lastTerminal: { at: 30, runID: "run-3", outcome: "failed" },
  });
  assertEquals(errored.activityAuthority, "current");
  assertEquals(errored.activity?.state, "ended");
  assertEquals(errored.activity?.outcome, "error");
  assertEquals(errored.activity?.cause, "Model error");
  assertEquals(errored.activity?.terminal?.outcome, "failed");
});

Deno.test("ACP sessions.get hydrate matches live #publish activity and activityAuthority", async () => {
  const peer = fake();
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    await f.adapter.core.createSession({ directory });
    const { signal } = new AbortController();
    const hydrated = (await f.native.sessions.get(
      { id, purpose: "hydrate" },
      { signal },
    )).session;
    const published = f.sessionReports.flatMap((r) => r.upsert ?? [])
      .findLast((row) => row.id === id);
    assert(published);
    assertEquals(hydrated.activityAuthority, "current");
    assertEquals(hydrated.activityAuthority, published.activityAuthority);
    assertEquals(hydrated.activity, published.activity);
  } finally {
    await f.adapter.core.stop();
  }
});
