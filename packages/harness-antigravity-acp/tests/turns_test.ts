// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { PromptSendInput } from "@otk/contract";
import { AdapterFailure } from "../acp.ts";
import {
  call,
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
