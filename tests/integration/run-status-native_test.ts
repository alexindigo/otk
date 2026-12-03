// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Message, MessagePage } from "@otk/protocol";
import { createTranscriptProjection } from "@otk/client";
import { FakeLlm } from "../support/fake-llm.ts";
import { startNative } from "../support/native-fixture.ts";
import { waitFor } from "../support/opencode.ts";
import { test } from "../support/resources.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { WsClient } from "../support/ws-client.ts";

function hasText(item: Message, text: string) {
  return item.parts.some((part) =>
    part.kind === "text" &&
    part.blocks.some((block) =>
      block.b === "paragraph" && block.inline.some((inline) =>
        inline.i === "text" && inline.text === text
      )
    )
  );
}

function verdict(page: MessagePage, prompt: string) {
  const owner = createTranscriptProjection();
  owner.reset(page.items);
  const turn = page.items.find((item) =>
    item.role === "user" && hasText(item, prompt)
  );
  return turn && owner.state.repliesByID[`reply:${turn.id}`]?.runStatus;
}

test("2.229: the adapter publishes native recovery and terminal failure on the causal turn", async () => {
  const provider = new FakeLlm();
  provider.queue(
    { failure: { status: 503, message: "The provider is unavailable" } },
    { chunks: ["The provider recovered."] },
    { failure: { status: 403, message: "The provider refused this run" } },
  );
  const native = await startNative(provider);
  const session = await native.createSession("Run verdicts");
  const app = await SidecarTest.start(native);
  const ws = new WsClient(app.url);
  const reload = new WsClient(app.url);
  const send = (text: string) =>
    ws.rpc("session.prompt", {
      sessionID: session.id,
      mode: "normal",
      model: { provider: "fake", model: "scripted" },
      parts: [{ kind: "text", text }],
    });
  const page = () =>
    ws.rpc<MessagePage>("session.messages", { sessionID: session.id });
  try {
    await ws.connect(native.directory, session.id);
    ws.send({ t: "subscribe", sessionID: session.id });
    await page();
    await send("Recover the first run");
    const retry = await ws.wait((frame) =>
      frame.t === "content" && frame.event.op === "message.upsert" &&
      frame.event.message.role === "context" &&
      frame.event.message.runStatus?.state === "retrying"
    );
    assert(
      retry.t === "content" && retry.event.op === "message.upsert" &&
        retry.event.message.role === "context",
    );
    const scheduled = retry.event.message.runStatus;
    assert(scheduled?.state === "retrying");
    assertEquals(scheduled.attempt, 2);
    assert(scheduled.cause.includes("The provider is unavailable"));
    await reload.connect(native.directory, session.id);
    reload.send({ t: "subscribe", sessionID: session.id });
    const reloaded = await reload.rpc<MessagePage>("session.messages", {
      sessionID: session.id,
    });
    assertEquals(
      verdict(reloaded, "Recover the first run"),
      scheduled,
      "a fresh transcript acquires the same retry during native backoff",
    );
    const recovered = await waitFor(
      page,
      (p) =>
        p.items.some((item) =>
          item.role === "assistant" && item.time.completed !== undefined &&
          hasText(item, "The provider recovered.") && p.items.some((row) =>
            row.role === "context" && row.parts.some((part) =>
              part.kind === "external" &&
              (part.name === "opencode-v2/idle" ||
                part.name === "opencode-v1/session.retry")
            )
          )
        ),
    );
    await send("Fail the next run");
    const failed = await waitFor(
      page,
      (p) =>
        p.items.some((item) =>
          item.parts.some((part) =>
            part.kind === "external" &&
            part.failure?.code === "native.execution"
          )
        ),
    );
    assertEquals(provider.pending, 0);
    assertEquals(
      verdict(recovered, "Recover the first run")?.state,
      "done",
      "recovered run is done",
    );
    assertEquals(
      verdict(failed, "Recover the first run")?.state,
      "done",
      "the next run cannot fail the recovered turn",
    );
    const terminal = verdict(failed, "Fail the next run");
    assert(terminal?.state === "failed", "terminal failure is published");
    assert(terminal.cause.includes("The provider refused this run"));
  } finally {
    await reload.close();
    await ws.close();
    await app.stop();
    await native.stop();
  }
});
