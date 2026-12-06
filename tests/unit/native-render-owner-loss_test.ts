// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import type { BrowserNative } from "../support/browser-native.ts";
import { serve } from "../support/http.ts";
import { nativeMessageScenario } from "../support/native-message-scenario.ts";
import { nativeRenderEndingControl } from "../support/native-render-ending.ts";
import { bounded, test } from "../support/resources.ts";

const sessionID = "ses_render";
const messageID = "msg_render";
const text = "prefix\nunfinished tail";
const v1Delta = {
  type: "message.part.delta",
  properties: {
    sessionID,
    messageID,
    partID: "prt_render",
    field: "text",
    delta: text,
  },
};
const v2Delta = {
  type: "session.text.delta",
  data: { sessionID, assistantMessageID: messageID, ordinal: 0, delta: text },
};

Deno.test("owner-loss fence cannot arm early or forward a native terminal event", () => {
  const ending = nativeRenderEndingControl();
  ending.scope(sessionID);
  assertThrows(() => ending.arm("owner-loss"));
  assertEquals(ending.drop(v2Delta), false);
  ending.arm("owner-loss");
  assertEquals(ending.blocksEventStream(), true);
  const terminal = { type: "session.step.ended", data: { sessionID } };
  assertEquals(ending.drop(terminal), true);
  assertEquals(ending.observe().terminal, undefined);
  ending.release();
  assertEquals(ending.blocksEventStream(), false);
  assertEquals(ending.drop(terminal), false);
  ending.scope(sessionID);
  assertEquals(ending.drop(v1Delta), false);
  assertEquals(ending.drop(terminal), false);
  assertThrows(() => ending.arm("owner-loss"));
});

for (
  const [kind, path, wireEvent] of [
    ["opencode-v1", "/global/event", { payload: v1Delta }],
    ["opencode-v2-server", "/api/event", v2Delta],
  ] as const
) {
  test(`native owner-loss cuts ${path} and refuses replacement streams until release`, async () => {
    let upstreamStreams = 0;
    const opened = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const bytes = new TextEncoder().encode(
      `data: ${JSON.stringify(wireEvent)}\n\n`,
    );
    const upstreamLifetime = new AbortController();
    const upstream = serve(
      {
        hostname: "127.0.0.1",
        port: 0,
        onListen() {},
        signal: upstreamLifetime.signal,
      },
      async (request) => {
        if (new URL(request.url).pathname !== path) return new Response("read");
        if (++upstreamStreams === 2) {
          opened.resolve();
          await unblock.promise;
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    );
    // No helper preparation on this profile; only the URL/kind seam is used.
    const native = { kind, url: `http://127.0.0.1:${upstream.addr.port}` };
    const scenario = await nativeMessageScenario(
      native as BrowserNative,
      "messages-render-stability",
    );
    const lifetime = new AbortController();
    const request = (pathname: string = path) =>
      fetch(scenario.url + pathname, { signal: lifetime.signal });
    let late: Promise<Response> | undefined;
    try {
      scenario.control("hold", sessionID);
      const response = await request();
      assertEquals(response.status, 200);
      const reader = response.body!.getReader();
      assertEquals((await reader.read()).done, false);
      assertEquals(
        scenario.observe().render?.deltas.map((delta) => delta.delta),
        [text],
      );
      late = request();
      await bounded("replacement reached upstream", opened.promise);
      scenario.control("freeze", "owner-loss");
      assert(
        await bounded(
          "owner stream closed",
          reader.read().then(
            (chunk) => chunk.done,
            () => true, // Depending on transport shutdown, EOF or a read error.
          ),
        ),
      );
      unblock.resolve();
      const racing = await late;
      assertEquals(racing.status, 503);
      await racing.body?.cancel();
      const refused = await request();
      assertEquals(refused.status, 503);
      await refused.body?.cancel();
      assertEquals(upstreamStreams, 2);
      assertEquals(await (await request("/read-proof")).text(), "read");
      assertEquals(scenario.observe().render?.cutStreams, 1);
      assertEquals(scenario.observe().render?.refusedStreams, 2);
      assertEquals(scenario.observe().render?.terminal, undefined);
      scenario.release();
      const reconnected = await request();
      assertEquals(reconnected.status, 200);
      await reconnected.body?.cancel();
      assertEquals(upstreamStreams, 3);
    } finally {
      unblock.resolve();
      lifetime.abort();
      upstreamLifetime.abort();
      await late?.catch(() => undefined);
    }
  });
}
