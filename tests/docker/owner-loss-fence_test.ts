// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { OwnerLossFence } from "./owner-loss-fence.ts";

const origin = "http://127.0.0.1:1";

function event(type: string, sessionID: string, detail = {}) {
  return `data: ${
    JSON.stringify({ type, data: { sessionID, ...detail } })
  }\r\n\r\n`;
}

Deno.test("Docker V2 owner-loss fence forwards the live delta and drops scoped terminal events and reads", async () => {
  const bytes = new TextEncoder();
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const paths: string[] = [];
  const inFlight = Promise.withResolvers<Uint8Array>();
  const fence = new OwnerLossFence((input) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    return Promise.resolve(
      path === "/api/event"
        ? new Response(stream.readable, {
          headers: { "content-type": "text/event-stream" },
        })
        : path === "/api/session/right"
        ? new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(await inFlight.promise);
              controller.close();
            },
          }),
        )
        : Response.json({ path }),
    );
  });
  fence.scope("right");
  const response = await fence.fetch(`${origin}/api/event`);
  const reader = response.body!.pipeThrough(new TextDecoderStream())
    .getReader();
  const native = new AbortController();
  const blocked = (path: string) =>
    fence.fetch(`${origin}${path}`, { signal: native.signal }).then(
      async (response) => {
        await response.body?.cancel();
        return "leaked";
      },
      (error) => error,
    );
  const metadata = blocked("/api/session/right");
  const pending = [metadata];
  try {
    const delta = event("session.text.delta", "right", {
      assistantMessageID: "reply",
      ordinal: 1,
      delta: "tail",
    });
    const [forwarded] = await Promise.all([
      reader.read(),
      (async () => {
        await writer.write(bytes.encode(delta.slice(0, -1)));
        await writer.write(bytes.encode(delta.slice(-1)));
      })(),
    ]);
    assertEquals(forwarded.value, delta);
    assertEquals(fence.deltas, [{
      messageID: "reply",
      ordinal: 1,
      text: "tail",
    }]);
    fence.arm();
    inFlight.resolve(bytes.encode('{"idle":true}'));
    pending.push(blocked("/api/session/active"));
    pending.push(blocked("/api/session/right/message/reply"));
    const other = event("session.execution.succeeded", "other");
    const terminal = event("session.execution.succeeded", "right");
    const [remaining] = await Promise.all([
      reader.read(),
      writer.write(bytes.encode(terminal + other)),
    ]);
    assertEquals(remaining.value, other);
    assertEquals(fence.endings, [{
      type: "session.execution.succeeded",
      messageID: undefined,
    }]);
    await (await fence.fetch(`${origin}/api/session/other/message/reply`))
      .json();
    await (await fence.fetch(`${origin}/api/session/right/prompt`, {
      method: "POST",
    })).json();
    assertEquals(paths, [
      "/api/event",
      "/api/session/right",
      "/api/session/other/message/reply",
      "/api/session/right/prompt",
    ]);
    native.abort();
    assertEquals(
      await Promise.all(pending),
      pending.map(() => native.signal.reason),
    );
    assertEquals([...fence.reads].sort(), [
      "/api/session/active",
      "/api/session/right",
      "/api/session/right/message/reply",
    ]);
  } finally {
    inFlight.resolve(bytes.encode("{}"));
    native.abort();
    fence.close();
    await Promise.allSettled([...pending, reader.cancel(), writer.abort()]);
    reader.releaseLock();
    writer.releaseLock();
  }
});
