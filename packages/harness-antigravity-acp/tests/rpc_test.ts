// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { antigravitySessionID } from "../ids.ts";
import { AcpError, AcpPeer, encodeFrame, readFrames } from "../rpc.ts";

const encode = new TextEncoder();

Deno.test("ACP classifies a no-browser sign-in response and discards native error details", async () => {
  const incoming = new TransformStream<Uint8Array, Uint8Array>();
  const feed = incoming.writable.getWriter();
  const outgoing = new TransformStream<Uint8Array, Uint8Array>();
  const sent = readFrames(outgoing.readable);
  const peer = new AcpPeer(incoming.readable, outgoing.writable, {
    request: () => Promise.resolve({}),
    notification() {},
  });
  const privateValue = "sensitive-native-data";
  try {
    for (
      const [code, message, expected] of [
        [-32603, `No browser is available here: ${privateValue}`, "sign-in"],
        [-32602, `No browser is available here: ${privateValue}`, undefined],
        [-32603, `${privateValue}: No browser is available here`, undefined],
        [-32603, { value: privateValue }, undefined],
      ] as const
    ) {
      const pending = peer.call("session/list", {});
      const rejected = assertRejects(() => pending, AcpError);
      const { value } = await sent.next();
      await feed.write(encodeFrame({
        jsonrpc: "2.0",
        id: value?.id,
        error: { code, message, data: privateValue },
      }));
      const error = await rejected;
      assertEquals(error.code, code);
      assertEquals(Reflect.get(error, "kind"), expected);
      assertEquals(error.message, `ACP request failed (${code})`);
      assertEquals(JSON.stringify(error).includes(privateValue), false);
      assertEquals(error.stack?.includes(privateValue), false);
    }
  } finally {
    await peer.close();
    feed.releaseLock();
    await sent.return(undefined);
  }
});

Deno.test("ACP skips blank lines and reports a split stray line once", async () => {
  const first = { jsonrpc: "2.0", method: "first" };
  const second = { jsonrpc: "2.0", method: "second" };
  const seen: unknown[] = [];
  const input = ReadableStream.from([
    encodeFrame(first),
    encode.encode("\n\r\n \t\r\n  native "),
    encode.encode("banner\n"),
    encodeFrame(second),
  ]);
  for await (
    const frame of readFrames(input, undefined, undefined, (line) => {
      seen.push(line);
    })
  ) seen.push(frame);
  assertEquals(seen, [first, "  native banner", second]);
});

Deno.test("ACP retires the peer for malformed frame-looking output", async () => {
  for (const line of ["{not JSON}\n", '{"jsonrpc":"1.0"}\n', "[{}]\n", "{"]) {
    const peer = new AcpPeer(
      ReadableStream.from([encode.encode(line)]),
      new WritableStream(),
      { request: () => Promise.resolve({}), notification() {} },
    );
    await assertRejects(() => peer.call("pending", {}), Error, "disconnected");
    await peer.done;
  }
});

Deno.test("ACP survives a stray line and a throwing notification during a pending RPC", async () => {
  const incoming = new TransformStream<Uint8Array>();
  const feed = incoming.writable.getWriter();
  const output = new TransformStream<Uint8Array>();
  const sent = readFrames(output.readable);
  const seen: string[] = [];
  const peer = new AcpPeer(incoming.readable, output.writable, {
    request: () => Promise.resolve({}),
    stray(line) {
      seen.push(line);
    },
    notification(method) {
      if (method === "bad") throw new Error("Bad update");
      seen.push(method);
    },
    dropped(method) {
      seen.push(`dropped ${method}`);
    },
  });
  try {
    const pending = peer.call("initialize", {});
    const { value } = await sent.next();
    await feed.write(encode.encode("native banner\n"));
    await feed.write(encodeFrame({ jsonrpc: "2.0", method: "bad" }));
    await feed.write(encodeFrame({ jsonrpc: "2.0", method: "good" }));
    await feed.write(
      encodeFrame({ jsonrpc: "2.0", id: value?.id, result: "reply" }),
    );
    assertEquals(await pending, "reply");
    assertEquals(seen, ["native banner", "dropped bad", "good"]);
  } finally {
    await peer.close();
    feed.releaseLock();
    await sent.return(undefined);
  }
});

Deno.test("ACP frames survive split multibyte text, and separate batched lines", async () => {
  const first = { jsonrpc: "2.0", method: "chunk", params: { text: "𝄞\n" } };
  const second = { jsonrpc: "2.0", id: 1, result: {} };
  const bytes = Uint8Array.from([
    ...encodeFrame(first),
    ...encodeFrame(second),
  ]);
  const split = bytes.indexOf(0xf0) + 1;
  const stream = ReadableStream.from([
    bytes.slice(0, split),
    bytes.slice(split),
  ]);
  const decoded = [];
  for await (const frame of readFrames(stream)) decoded.push(frame);
  assertEquals(decoded, [first, second]);
});

Deno.test("ACP rejects truncated or over-budget frames", async () => {
  const bytes = new TextEncoder().encode('{"jsonrpc":"2.0"}');
  for (const limit of [64, 8]) {
    await assertRejects(
      async function consumeInvalid() {
        for await (const _ of readFrames(ReadableStream.from([bytes]), limit)) {
          throw new Error("Invalid frame delivered");
        }
      },
      Error,
      limit === 64 ? "Truncated" : "too large",
    );
  }
});

Deno.test("ACP request replies can arrive while a peer permission is pending", async () => {
  const incoming = new TransformStream<Uint8Array, Uint8Array>();
  const feed = incoming.writable.getWriter();
  const output = new TransformStream<Uint8Array, Uint8Array>();
  const sent = readFrames(output.readable);
  const permission = Promise.withResolvers<unknown>();
  const notifications: unknown[] = [];
  const peer = new AcpPeer(incoming.readable, output.writable, {
    request(method, params) {
      assertEquals([method, params], ["permission", { token: 7 }]);
      return permission.promise;
    },
    notification(method, params) {
      notifications.push([method, params]);
    },
  });
  const pending = peer.call("initialize", { protocolVersion: 1 });
  const call = (await sent.next()).value;
  await feed.write(
    encodeFrame({
      jsonrpc: "2.0",
      id: "ask",
      method: "permission",
      params: { token: 7 },
    }),
  );
  await feed.write(
    encodeFrame({
      jsonrpc: "2.0",
      method: "update",
      params: { text: "hello" },
    }),
  );
  await feed.write(
    encodeFrame({
      jsonrpc: "2.0",
      id: call?.id,
      result: { protocolVersion: 1 },
    }),
  );
  assertEquals(await pending, { protocolVersion: 1 });
  assertEquals(notifications, [["update", { text: "hello" }]]);
  permission.resolve({ selected: "once" });
  assertEquals((await sent.next()).value, {
    jsonrpc: "2.0",
    id: "ask",
    result: { selected: "once" },
  });
  const cancelled = new AbortController();
  const late = peer.call("list", {}, cancelled.signal);
  const request = (await sent.next()).value;
  cancelled.abort();
  await assertRejects(() => late, DOMException, "aborted");
  await feed.write(
    encodeFrame({ jsonrpc: "2.0", id: request?.id, result: "late" }),
  );
  await peer.close();
  feed.releaseLock();
  await sent.return(undefined);
});

Deno.test("agy session identifiers round trip opaque IDs without cross-provider admission", () => {
  for (const native of ["e7d8c6b5", "session/-𐌰", "agyv1-already-qualified"]) {
    const qualified = antigravitySessionID.encode(native);
    assertEquals(qualified.startsWith("agyv1-"), true);
    assertEquals(antigravitySessionID.decode(qualified), native);
  }
  assertThrows(() => antigravitySessionID.decode("opcv2-ses_id"));
  assertThrows(() => antigravitySessionID.decode("agyv1-"));
  assertThrows(() => antigravitySessionID.encode(""));
});
