// SPDX-License-Identifier: LGPL-3.0-only
import { test } from "../support/resources.ts";
import { assert, assertEquals } from "@std/assert";
import { FakeLlm } from "../support/fake-llm.ts";

test("held provider replies deliver content but cannot finish before release", async () => {
  const fake = new FakeLlm();
  try {
    const reply = fake.queueHeld({ chunks: ["Held content."] });
    const response = await fetch(
      `http://127.0.0.1:${fake.port}/v1/chat/completions`,
      {
        method: "POST",
        body: JSON.stringify({ stream: true, messages: [] }),
      },
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("Held content.")) {
      const next = await reader.read();
      assert(!next.done);
      text += decoder.decode(next.value);
    }
    assert(!text.includes("[DONE]"));
    let finished = false;
    const pending = reader.read().then((next) => {
      finished = true;
      return next;
    });
    await Promise.resolve();
    assertEquals(finished, false);
    reply.release();
    reply.release();
    let next = await pending;
    while (!next.done) {
      text += decoder.decode(next.value);
      next = await reader.read();
    }
    assert(text.includes('"finish_reason":"stop"'));
    assert(text.includes("[DONE]"));
  } finally {
    await fake.stop();
  }
});

test("provider teardown releases outstanding held replies", async () => {
  const fake = new FakeLlm();
  fake.queueHeld({ chunks: ["Teardown content."] });
  const response = await fetch(
    `http://127.0.0.1:${fake.port}/v1/chat/completions`,
    {
      method: "POST",
      body: JSON.stringify({ stream: true, messages: [] }),
    },
  );
  const body = response.text();
  await fake.stop();
  assert((await body).includes("[DONE]"));
});

test("a held finish streams its tool call at once; a held start holds the tool call until release", async () => {
  const fake = new FakeLlm();
  const tool = { name: "bash", input: { command: "echo first" } };
  /** Read until the held heartbeat shows the stream is waiting. */
  async function untilHeld(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes(": held")) {
      const next = await reader.read();
      assert(!next.done);
      text += decoder.decode(next.value);
    }
    return text;
  }
  const stream = () =>
    fetch(`http://127.0.0.1:${fake.port}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ stream: true, messages: [] }),
    }).then((response) => response.body!.getReader());
  try {
    // A held finish: a native runtime already has the tool call.
    const finish = fake.queueHeld({ chunks: [], tool });
    const late = await stream();
    assert((await untilHeld(late)).includes("tool_calls"));
    finish.release();
    await late.cancel();
    // A held start: nothing of the step, its tool call included, leaves.
    const start = fake.queueHeldStart({ chunks: [], tool });
    const reader = await stream();
    assert(!(await untilHeld(reader)).includes("tool_calls"));
    start.release();
    const decoder = new TextDecoder();
    let text = "";
    for (
      let next = await reader.read();
      !next.done;
      next = await reader.read()
    ) {
      text += decoder.decode(next.value);
    }
    assert(text.includes("tool_calls"));
    assert(text.includes('"finish_reason":"tool_calls"'));
  } finally {
    await fake.stop();
  }
});
