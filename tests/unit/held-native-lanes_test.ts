// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { nativeResponseHold } from "../support/held-native-lanes.ts";

for (
  const [kind, prefix, inventory] of [
    ["opencode-v1", "", "/session/status"],
    ["opencode-v2-server", "/api", "/session/active"],
  ] as const
) {
  Deno.test(`${kind} holds one native inventory response across foreground reads`, async () => {
    const gate = nativeResponseHold(kind);
    const request = (path: string) =>
      new Request(`http://native${prefix}${path}`);
    const reply = (text: string) => Promise.resolve(new Response(text));
    const upstream = Promise.withResolvers<Response>();
    gate.arm("native-inventory");
    assertThrows(() => gate.arm("native-inventory"));
    const held = gate.forward(request(inventory), () => upstream.promise);
    try {
      assertEquals(gate.observe()?.pending, false);
      upstream.resolve(new Response("actual inventory"));
      await Promise.resolve();
      const expected = {
        lane: "native-inventory" as const,
        path: prefix + inventory,
        pending: true,
      };
      assertEquals(gate.observe(), expected);
      for (
        const path of [
          "/session/ses_foreground",
          "/session",
          "/event",
          inventory,
        ]
      ) {
        assertEquals(
          await (await gate.forward(request(path), () => reply(path))).text(),
          path,
        );
        assertEquals(gate.observe(), expected);
      }
    } finally {
      gate.release();
    }
    assertEquals(await (await held).text(), "actual inventory");
    assertEquals(gate.observe(), null);
  });

  Deno.test(`${kind} digest hold is keyed and joins request abort`, async () => {
    const gate = nativeResponseHold(kind);
    const signal = new AbortController();
    assertThrows(() => gate.arm("native-digest"));
    gate.arm("native-digest", "opcv2-ses_background");
    const message = (id: string) =>
      new Request(`http://native${prefix}/session/${id}/message`, {
        signal: signal.signal,
      });
    const reply = () => Promise.resolve(new Response("messages"));
    assertEquals(
      await (await gate.forward(message("ses_foreground"), reply)).text(),
      "messages",
    );
    assertEquals(gate.observe()?.path, undefined);
    const response = new Response("body to cancel");
    const held = gate.forward(
      message("ses_background"),
      () => Promise.resolve(response),
    );
    const joined = assertRejects(() => held, DOMException, "aborted");
    try {
      await Promise.resolve();
      assertEquals(gate.observe()?.pending, true);
      signal.abort();
      await joined;
      assertEquals(response.bodyUsed, true);
      assertEquals(gate.observe()?.pending, false);
    } finally {
      gate.release();
    }
  });
}
