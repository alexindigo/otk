// SPDX-License-Identifier: LGPL-3.0-only
import { gzipSync } from "node:zlib";
import { assertEquals, assertThrows } from "@std/assert";
import {
  browserWsDecodeHelperSource,
  createBrowserWsScript,
  decodeBrowserWsPayload,
  decodeWsTestPayload,
  listenWsMessages,
  parseWsTestFrame,
} from "../support/ws-frame.ts";

const utf8 = new TextEncoder();

Deno.test("decodeWsTestPayload and parseWsTestFrame decode text, plain binary, and gzip binary", () => {
  const frame = {
    t: "prefs",
    prefs: { theme: "otk-dark", pad: "x".repeat(2000) },
  };
  const json = JSON.stringify(frame);
  const plainBytes = utf8.encode(json);
  const gzipped = new Uint8Array(gzipSync(plainBytes));
  const gzippedBuffer = gzipped.buffer.slice(
    gzipped.byteOffset,
    gzipped.byteOffset + gzipped.byteLength,
  );

  assertEquals(decodeWsTestPayload(json), json);
  assertEquals(decodeWsTestPayload(plainBytes), json);
  assertEquals(decodeWsTestPayload(gzipped), json);
  assertEquals(decodeWsTestPayload(gzippedBuffer), json);
  assertEquals(decodeWsTestPayload(new DataView(gzippedBuffer)), json);

  assertEquals(parseWsTestFrame<typeof frame>(json), frame);
  assertEquals(parseWsTestFrame<typeof frame>(gzipped), frame);
  assertEquals(parseWsTestFrame<typeof frame>(gzippedBuffer), frame);
});

Deno.test("decodeBrowserWsPayload returns plain strings synchronously and inflates gzip binary payloads", async () => {
  const frame = {
    t: "index.snapshot",
    entries: [{ id: "s1", body: "a".repeat(2048) }],
  };
  const json = JSON.stringify(frame);
  const gzipped = new Uint8Array(gzipSync(utf8.encode(json)));
  const arrayBuffer = gzipped.buffer.slice(
    gzipped.byteOffset,
    gzipped.byteOffset + gzipped.byteLength,
  );

  assertEquals(decodeBrowserWsPayload(json), json);
  assertEquals(await decodeBrowserWsPayload(arrayBuffer), json);
  assertEquals(await decodeBrowserWsPayload(gzipped), json);
  assertEquals(await decodeBrowserWsPayload(new Blob([gzipped])), json);
  assertEquals(decodeBrowserWsPayload(utf8.encode(json)), json);
  assertThrows(() => decodeBrowserWsPayload(42), TypeError);
});

Deno.test("listenWsMessages preserves FIFO order across gzip binary and text frames", async () => {
  const socket = new EventTarget();
  const seen: string[] = [];
  let done!: () => void;
  const allArrived = new Promise<void>((resolve) => done = resolve);
  listenWsMessages(socket, (raw) => {
    seen.push(raw);
    if (seen.length === 3) done();
  });

  const first = JSON.stringify({ t: "welcome", seq: 1 });
  const second = JSON.stringify({
    t: "load.chunk",
    seq: 2,
    pad: "z".repeat(2048),
  });
  const third = JSON.stringify({ t: "content", seq: 3 });
  const gzippedSecond = new Uint8Array(gzipSync(utf8.encode(second)));
  const secondBuffer = gzippedSecond.buffer.slice(
    gzippedSecond.byteOffset,
    gzippedSecond.byteOffset + gzippedSecond.byteLength,
  );

  socket.dispatchEvent(new MessageEvent("message", { data: first }));
  // Synchronous delivery for plain text when no binary decode is in flight.
  assertEquals(seen, [first]);

  socket.dispatchEvent(new MessageEvent("message", { data: secondBuffer }));
  socket.dispatchEvent(new MessageEvent("message", { data: third }));
  // Third frame waits behind the in-flight gzip binary second frame.
  assertEquals(seen, [first]);

  await allArrived;
  assertEquals(seen, [first, second, third]);
});

Deno.test("createBrowserWsScript and browserWsDecodeHelperSource execute standalone", async () => {
  const received: string[] = [];
  let done!: () => void;
  const arrived = new Promise<void>((resolve) => done = resolve);
  const helper = browserWsDecodeHelperSource();
  const socket = new EventTarget();
  const run = new Function(
    "socket",
    "received",
    "done",
    `${helper}\nlistenWsMessages(socket, (raw) => { received.push(raw); done(); });`,
  );
  run(socket, received, done);

  const payload = JSON.stringify({
    t: "harness",
    state: "connected",
    pad: "k".repeat(1500),
  });
  const gzipped = new Uint8Array(gzipSync(utf8.encode(payload)));
  const payloadBuffer = gzipped.buffer.slice(
    gzipped.byteOffset,
    gzipped.byteOffset + gzipped.byteLength,
  );
  socket.dispatchEvent(new MessageEvent("message", { data: payloadBuffer }));
  await arrived;
  assertEquals(received, [payload]);

  const wrapped = createBrowserWsScript((listen, decode) => {
    (globalThis as Record<string, unknown>).__wsTestCheck = {
      hasListen: typeof listen === "function",
      hasDecode: typeof decode === "function",
    };
  });
  wrapped();
  const check = (globalThis as Record<string, unknown>).__wsTestCheck as {
    hasListen: boolean;
    hasDecode: boolean;
  };
  delete (globalThis as Record<string, unknown>).__wsTestCheck;
  assertEquals(check, { hasListen: true, hasDecode: true });
});
