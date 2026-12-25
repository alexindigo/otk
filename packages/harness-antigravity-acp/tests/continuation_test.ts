// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { AntigravityAdapter } from "../adapter.ts";
import { antigravitySessionID as ids } from "../ids.ts";
import { directory } from "./fixture.ts";
import {
  call,
  fakeScheduler,
  scriptedAgent,
  scriptedHarness,
  scriptedID,
  scriptedOther,
} from "./agent-script.ts";

const wake = {
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: "Background work finished" },
};
const approval = {
  sessionId: ids.decode(scriptedID),
  toolCall: { toolCallId: "background-tool", title: "Background tool" },
  options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }],
};

function setup(agent = scriptedAgent()) {
  const time = fakeScheduler();
  const f = scriptedHarness(
    agent,
    (context) =>
      new AntigravityAdapter(context, undefined, undefined, {
        scheduler: time.scheduler,
        settlems: 20,
        quietms: 100,
      }),
  );
  function send() {
    return f.prompt.send!({
      id: scriptedID,
      correlation: "foreground",
      parts: [{ kind: "text", text: "Open session" }],
    }, call);
  }
  function continuation() {
    return f.observed.flatMap((event) =>
      event.kind === "transcript" ? event.value.upsert?.messages ?? [] : []
    ).filter(({ id }) => id.startsWith("acp:cont:"));
  }
  function waitForChunk() {
    return f.waitFor((event) =>
      event.kind === "transcript" &&
      !!event.value.append?.some(({ message }) =>
        message.startsWith("acp:cont:")
      )
    );
  }
  return { agent, f, time, send, continuation, waitForChunk };
}

Deno.test("ACP wake publishes busy, assistant content, then idle without per-turn tokens", async () => {
  const { agent, f, time, send, continuation, waitForChunk } = setup();
  await f.start();
  try {
    await send();
    const peer = agent.connections[0];
    const next = f.observed.length;
    await peer.update(scriptedID, {
      sessionUpdate: "tool_call_update",
      toolCallId: "untracked",
      status: "completed",
    });
    await peer.update(scriptedID, { sessionUpdate: "usage_update" });
    await peer.update(scriptedID, wake);
    await waitForChunk();
    const [reply] = continuation();
    assert(reply);
    const events = f.observed.slice(next);
    assertEquals(
      events.filter((event) =>
        event.kind === "sessions" &&
        event.value.upsert?.some((row) => row.activity?.state === "busy")
      ).length,
      1,
    );
    assert(
      events.findIndex((event) =>
        event.kind === "sessions" &&
        event.value.upsert?.some((row) => row.activity?.state === "busy")
      ) < events.findIndex((event) =>
        event.kind === "transcript" &&
        event.value.upsert?.messages?.some(({ id }) => id === reply.id)
      ),
    );
    await peer.update(scriptedID, { sessionUpdate: "usage_update" });
    await peer.ask({
      ...approval,
      sessionId: ids.decode(scriptedOther),
    });
    time.advance(19);
    assertEquals(continuation().length, 1);
    time.advance(1);
    const terminal = continuation().at(-1)!;
    assert(terminal.terminal && !("tokens" in terminal));
    assertEquals(terminal.replyTo, undefined);
    assertEquals(terminal.parts.map(({ text }) => text), [wake.content.text]);
    const terminalActivity = f.observed.flatMap((event) =>
      event.kind === "sessions" ? event.value.activity ?? [] : []
    ).filter((fact) => fact.terminal?.runID === reply.id);
    assertEquals(terminalActivity.length, 1);
    assertEquals(terminalActivity[0].state, "ended");
    assertEquals(terminalActivity[0].terminal?.origin, "live");
    assertEquals(terminalActivity[0].terminal?.observedLive, true);
    assertEquals(
      terminalActivity[0].completion,
      { pending: [], confirmed: terminalActivity[0].terminal?.terminal },
    );
    assert(
      !f.observed.some((event) =>
        event.kind === "sessions" &&
        event.value.upsert?.some((row) =>
          row.activity?.terminal?.runID === reply.id
        )
      ),
    );
    assertEquals(time.timers(), 0);
  } finally {
    await f.native.stop();
  }
});

Deno.test("ACP out-of-prompt permission is offered and the chosen option reaches the agent", async () => {
  const { agent, f, time, send } = setup();
  await f.start();
  try {
    await send();
    const response = agent.connections[0].ask(approval);
    void response.catch(() => {});
    await f.waitFor((event) =>
      event.kind === "requests" && !!event.value.upsert?.length
    );
    assertEquals(time.timers(), 0);
    const permissions = f.native.capabilities.permissions!;
    const { items } = await permissions.list!({ id: scriptedID }, call);
    assertEquals(items.length, 1);
    await permissions.reply!({ requestID: items[0].id, optionId: "yes" }, call);
    assertEquals(await response, {
      outcome: { outcome: "selected", optionId: "yes" },
    });
    time.advance(100);
    assertEquals(time.timers(), 0);
  } finally {
    await f.native.stop();
  }
});

Deno.test("ACP live resume can open a continuation and block the overlapping prompt", async () => {
  const agent = scriptedAgent({
    load: true,
    async request({ method }, connection) {
      if (method === "session/resume") {
        await connection.update(scriptedID, wake);
      }
    },
  });
  const { f, time, send, continuation } = setup(agent);
  await f.start();
  try {
    assertEquals(await send(), {
      state: "blocked",
      blocker: "native-busy",
      correlation: "foreground",
    });
    assert(!agent.methods().includes("session/prompt"));
    assertEquals(continuation().length, 1);
    assertEquals(continuation()[0].sourceOrder, 0);
    time.advance(100);
    assertEquals(continuation().at(-1)?.terminal, true);
  } finally {
    await f.native.stop();
  }
});

Deno.test("ACP Stop sends cancel and settles a continuation as interrupted", async () => {
  const { agent, f, time, send, continuation, waitForChunk } = setup();
  await f.start();
  try {
    await send();
    await agent.connections[0].update(scriptedID, wake);
    await waitForChunk();
    await f.prompt.abort!({ id: scriptedID }, call);
    time.advance(20);
    const terminal = continuation().at(-1)!;
    assert(terminal.terminal && terminal.interrupted);
    assertEquals(
      agent.methods().filter((method) => method === "session/cancel").length,
      1,
    );
    assertEquals(time.timers(), 0);
  } finally {
    await f.native.stop();
  }
});

Deno.test("ACP session/load history and activation replay open no continuation", async () => {
  const agent = scriptedAgent({
    load: true,
    resume: false,
    async request({ method }, connection) {
      if (method !== "session/load") return;
      await connection.update(scriptedID, {
        ...wake,
        sessionUpdate: "user_message_chunk",
      });
      await connection.update(scriptedID, wake);
      await connection.ask(approval).catch(() => {});
    },
  });
  const { f, time, send, continuation } = setup(agent);
  await f.start();
  try {
    assertEquals((await send()).state, "started");
    assertEquals(continuation(), []);
    assert(
      !f.observed.some((event) =>
        event.kind === "requests" && !!event.value.upsert?.length
      ),
    );
    assertEquals(time.timers(), 0);
  } finally {
    await f.native.stop();
  }
});

Deno.test("ACP emits empty permission coverage on create, hold, and adopt and keeps metadata republishes non-live", async () => {
  const { agent, f, send } = setup();
  await f.start();
  try {
    const created = await f.native.capabilities["sessions.create"]!.create!(
      {
        idempotencyKey: "cov-create",
        workspace: { kind: "directory", path: directory },
      },
      call,
    );
    await f.native.capabilities["sessions.live"]!.hold!(
      { ids: [scriptedOther] },
      call,
    );
    await send();
    const coverage = (session: string) =>
      f.observed.filter((event) =>
        event.kind === "requests" &&
        event.value.session === session &&
        event.value.complete !== undefined
      ).map((event) =>
        event.kind === "requests" ? event.value.complete : undefined
      );
    for (const session of [created.session.id, scriptedOther, scriptedID]) {
      assertEquals(coverage(session), [{
        kind: "permission",
        ids: [],
        authority: "current",
      }]);
    }
    const response = agent.connections[0].ask(approval);
    void response.catch(() => {});
    await f.waitFor((event) =>
      event.kind === "requests" && !!event.value.upsert?.length
    );
    const asked = f.observed.findLast((event) =>
      event.kind === "requests" && !!event.value.upsert?.length
    );
    assert(asked?.kind === "requests");
    assertEquals(asked.value.upsert?.[0].fresh, true);
    const permissions = f.native.capabilities.permissions!;
    await permissions.reply!({
      requestID: asked.value.upsert![0].id,
      ownerSessionID: scriptedID,
      optionId: "yes",
    }, call);
    await response;

    await agent.connections[0].update(scriptedID, {
      sessionUpdate: "session_info_update",
      title: "Renamed after finish",
    });
    await f.waitFor((event) =>
      event.kind === "sessions" &&
      !!event.value.upsert?.some((row) =>
        row.id === scriptedID && row.title === "Renamed after finish"
      )
    );
    const renamed = f.observed.findLast((event) =>
      event.kind === "sessions" &&
      !!event.value.upsert?.some((row) =>
        row.id === scriptedID && row.title === "Renamed after finish"
      )
    );
    assert(renamed?.kind === "sessions");
    const renamedActivity = renamed.value.upsert!.find((row) =>
      row.id === scriptedID
    )?.activity;
    assertEquals(renamedActivity?.completion, undefined);
    assertEquals(renamedActivity?.terminal?.origin, undefined);
    assertEquals(renamedActivity?.terminal?.observedLive, undefined);
  } finally {
    await f.native.stop();
  }
});
