// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { PromptSendInput } from "@otk/contract";
import { AdapterFailure } from "../acp.ts";
import { AntigravityAdapter } from "../adapter.ts";
import { antigravitySessionID as ids } from "../ids.ts";
import {
  call,
  fakeScheduler,
  scriptedAgent,
  scriptedHarness,
  scriptedID,
} from "./agent-script.ts";

const input: PromptSendInput = {
  id: scriptedID,
  correlation: "scripted-turn",
  parts: [{ kind: "text", text: "Test a turn" }],
};

for (
  const method of [
    "session/load",
    "session/resume",
    "session/set_config_option",
  ]
) {
  Deno.test(`ACP Stop during ${method} cancels locally without a native prompt`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const agent = scriptedAgent({
      load: method === "session/load",
      async request(frame, connection) {
        if (frame.method !== method) return;
        if (method === "session/set_config_option") {
          await connection.update(scriptedID, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Stray output before dispatch" },
          });
        }
        entered.resolve();
        await release.promise;
      },
    });
    const f = scriptedHarness(agent);
    await f.start();
    const send = f.prompt.send!({
      ...input,
      selection: { model: { provider: "antigravity", model: "alternate" } },
      selectionEdits: ["model"],
    }, call);
    void send.catch(() => {});
    try {
      await entered.promise;
      assertEquals(
        await f.prompt.send!({ ...input, correlation: "second-turn" }, call),
        {
          correlation: "second-turn",
          state: "blocked",
          blocker: "native-busy",
        },
      );
      await f.prompt.abort!({ id: scriptedID }, call);
      assert(!agent.methods().includes("session/cancel"));
      const error = await assertRejects(
        () => send,
        AdapterFailure,
        "Prompt cancelled before dispatch",
      );
      assertEquals([error.code, error.outcome], ["aborted", "rejected"]);
      assert(!agent.methods().includes("session/prompt"));
      assert(
        !f.observed.some((event) =>
          event.kind === "transcript" && event.value.upsert?.messages?.length
        ),
      );
    } finally {
      release.resolve();
      await send.catch(() => {});
      await f.native.stop();
    }
  });
}

Deno.test("ACP Stop after dispatch sends exactly one cancel after the prompt", async () => {
  const cancelled = Promise.withResolvers<void>();
  const agent = scriptedAgent({
    async request(frame, connection) {
      if (frame.method !== "session/prompt") return;
      await connection.update(scriptedID, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Waiting for Stop" },
      });
      await cancelled.promise;
      return { stopReason: "cancelled" };
    },
    notification(frame) {
      if (frame.method === "session/cancel") cancelled.resolve();
    },
  });
  const f = scriptedHarness(agent);
  await f.start();
  const send = f.prompt.send!(input, call);
  void send.catch(() => {});
  try {
    await f.waitFor((event) =>
      event.kind === "transcript" &&
      event.value.upsert?.messages?.some((message) =>
          message.id === `${input.correlation}:assistant`
        ) === true
    );
    await f.prompt.abort!({ id: scriptedID }, call);
    assertEquals((await send).state, "started");
    assertEquals(
      agent.methods().filter((method) =>
        method === "session/prompt" || method === "session/cancel"
      ),
      ["session/prompt", "session/cancel"],
    );
    assert(
      f.observed.some((event) =>
        event.kind === "transcript" &&
        event.value.upsert?.messages?.some((message) =>
          message.id === `${input.correlation}:assistant` &&
          message.terminal && message.interrupted
        )
      ),
    );
  } finally {
    cancelled.resolve();
    await send.catch(() => {});
    await f.native.stop();
  }
});

Deno.test("ACP inactivity resets on output, pauses for tools and approval, then settles and recycles", async () => {
  const time = fakeScheduler();
  const wedged = Promise.withResolvers<void>();
  const agent = scriptedAgent({
    async request({ method, pipe }) {
      if (method === "session/prompt" && pipe === 1) await wedged.promise;
    },
  });
  const f = scriptedHarness(
    agent,
    (context) =>
      new AntigravityAdapter(context, undefined, undefined, {
        inactivityms: 100,
        scheduler: time.scheduler,
      }),
  );
  await f.start();
  const send = f.prompt.send!(input, call);
  void send.catch(() => {});
  try {
    await f.waitFor((event) =>
      event.kind === "sessions" &&
      !!event.value.upsert?.some((row) => row.activity?.state === "busy")
    );
    time.advance(90);
    const first = agent.connections[0];
    await first.update(scriptedID, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Activity" },
    });
    await f.waitFor((event) =>
      event.kind === "transcript" && !!event.value.append?.length
    );
    time.advance(90);
    assertEquals(agent.pipes(), 1);
    await first.update(scriptedID, {
      sessionUpdate: "tool_call",
      toolCallId: "watch-tool",
      status: "in_progress",
    });
    await f.waitFor((event) =>
      event.kind === "transcript" && !!event.value.upsert?.parts?.some(
        ({ part }) => part.kind === "tool" && part.call?.status === "running",
      )
    );
    assertEquals(time.timers(), 0);
    time.advance(1_000);
    const asked = first.ask({
      sessionId: ids.decode(scriptedID),
      toolCall: { toolCallId: "watch-tool" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    void asked.catch(() => {});
    await f.waitFor((event) =>
      event.kind === "requests" &&
      !!event.value.upsert?.length
    );
    await first.update(scriptedID, {
      sessionUpdate: "tool_call_update",
      toolCallId: "watch-tool",
      status: "completed",
    });
    await f.waitFor((event) =>
      event.kind === "transcript" && !!event.value.upsert?.parts?.some(
        ({ part }) => part.kind === "tool" && part.call?.status === "completed",
      )
    );
    assertEquals(time.timers(), 0);
    time.advance(1_000);
    const permissions = f.native.capabilities.permissions!;
    const { items } = await permissions.list!({ id: scriptedID }, call);
    await permissions.reply!({
      requestID: items[0].id,
      optionId: "allow",
    }, call);
    await asked;
    assertEquals(time.timers(), 1);
    time.advance(100);
    assertEquals((await send).state, "started");
    assert(
      f.observed.some((event) =>
        event.kind === "transcript" &&
        event.value.state?.failure?.observations.some(({ message }) =>
          message === "Antigravity stopped responding."
        )
      ),
    );
    assertEquals(
      (await f.prompt.send!({ ...input, correlation: "recycled" }, call)).state,
      "started",
    );
    assertEquals(agent.pipes(), 2);
    assertEquals(time.timers(), 0);
  } finally {
    wedged.resolve();
    await f.native.stop();
    await send.catch(() => {});
  }
});

for (const answerCancel of [false, true]) {
  Deno.test(`ACP ${answerCancel ? "clean" : "wedged"} cancellation clears timers`, async () => {
    const time = fakeScheduler();
    const started = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const agent = scriptedAgent({
      async request({ method, pipe }, connection) {
        if (method !== "session/prompt" || pipe !== 1) return;
        await connection.update(scriptedID, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting" },
        });
        started.resolve();
        await cancelled.promise;
        return { stopReason: "cancelled" };
      },
      notification({ method }) {
        if (method === "session/cancel" && answerCancel) cancelled.resolve();
      },
    });
    const f = scriptedHarness(
      agent,
      (context) =>
        new AntigravityAdapter(context, undefined, undefined, {
          inactivityms: 100,
          cancelms: 20,
          scheduler: time.scheduler,
        }),
    );
    await f.start();
    const send = f.prompt.send!(input, call);
    void send.catch(() => {});
    try {
      await started.promise;
      await f.prompt.abort!({ id: scriptedID }, call);
      if (!answerCancel) time.advance(20);
      assertEquals((await send).state, "started");
      assert(
        f.observed.some((event) =>
          event.kind === "transcript" &&
          event.value.upsert?.messages?.some((message) =>
            message.terminal && message.interrupted
          )
        ),
      );
      assertEquals(
        (await f.prompt.send!({ ...input, correlation: "after-stop" }, call))
          .state,
        "started",
      );
      assertEquals(agent.pipes(), answerCancel ? 1 : 2);
      assertEquals(time.timers(), 0);
    } finally {
      cancelled.resolve();
      await f.native.stop();
      await send.catch(() => {});
    }
  });
}
