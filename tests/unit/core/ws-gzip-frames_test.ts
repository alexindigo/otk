// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { gunzipSync } from "node:zlib";
import type { Harness } from "@otk/harness";
import { PROTOCOL_VERSION } from "@otk/protocol";
import { OtkDb, Prefs, prefsMigrations, requestsMigrations } from "@otk/store";
import {
  Connections,
  IndexStore,
  prefsOptions,
  RpcRegistry,
} from "../../../core/mod.ts";
import {
  encodeWirePacket,
  WS_GZIP_MIN_BYTES,
} from "../../../core/ws/connections.ts";
import { requestServices } from "../../support/core-request-services.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../support/message-pages.ts";
import { fixture } from "./support.ts";
import { test } from "../../support/resources.ts";

Deno.test("2.377: encodeWirePacket leaves disabled and small packets as plain text and gzips large compressible packets", () => {
  const small = JSON.stringify({ t: "ping" });
  assertEquals(encodeWirePacket(small, true), small);
  assertEquals(encodeWirePacket(small, false), small);

  const large = JSON.stringify({
    t: "inbox.snapshot",
    payload: "repeated-summary-entry-".repeat(200),
  });
  assert(large.length >= WS_GZIP_MIN_BYTES);
  assertEquals(encodeWirePacket(large, false), large);

  const encoded = encodeWirePacket(large, true);
  assert(encoded instanceof Uint8Array);
  assert(encoded.byteLength < large.length / 4);
  const decoded = new TextDecoder().decode(gunzipSync(encoded));
  assertEquals(decoded, large);
});

Deno.test("2.377: encodeWirePacket falls back to plain text when gzip is not smaller", () => {
  const random = new Uint8Array(WS_GZIP_MIN_BYTES);
  for (let i = 0; i < random.length; i++) {
    random[i] = (i * 73 + ((i * i) % 197)) & 0xff;
  }
  const highEntropy = btoa(String.fromCharCode(...random));
  assert(highEntropy.length >= WS_GZIP_MIN_BYTES);
  const encoded = encodeWirePacket(highEntropy, true);
  if (encoded instanceof Uint8Array) {
    assert(
      encoded.byteLength < new TextEncoder().encode(highEntropy).byteLength,
    );
  } else {
    assertEquals(encoded, highEntropy);
  }
});

test("2.377: Connections sends binary gzip frames only when negotiated in hello", async () => {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("not requested")),
      createSession: () => Promise.reject(new Error("not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const rpc = new RpcRegistry(backend, db);
  const requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    { ...requests, server: { build: "test", instance: "test" } },
    [],
  );
  const sentCompressed: Array<string | Uint8Array> = [];
  const sentPlain: Array<string | Uint8Array> = [];
  try {
    const gzipSocket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      close() {},
      send(data: string | Uint8Array) {
        sentCompressed.push(data);
      },
      onmessage: null,
    } as unknown as WebSocket;
    const plainSocket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      close() {},
      send(data: string | Uint8Array) {
        sentPlain.push(data);
      },
      onmessage: null,
    } as unknown as WebSocket;
    connections.accept(gzipSocket);
    connections.accept(plainSocket);
    await gzipSocket.onmessage!.call(
      gzipSocket,
      new MessageEvent("message", {
        data: JSON.stringify({
          t: "hello",
          protocol: PROTOCOL_VERSION,
          compress: "gzip",
        }),
      }),
    );
    await plainSocket.onmessage!.call(
      plainSocket,
      new MessageEvent("message", {
        data: JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION }),
      }),
    );
    await gzipSocket.onmessage!.call(
      gzipSocket,
      new MessageEvent("message", {
        data: JSON.stringify({ t: "subscribe", sessionID: "tstv1-gz" }),
      }),
    );
    await plainSocket.onmessage!.call(
      plainSocket,
      new MessageEvent("message", {
        data: JSON.stringify({ t: "subscribe", sessionID: "tstv1-gz" }),
      }),
    );
    const gzStart = sentCompressed.length;
    const plainStart = sentPlain.length;
    connections.content("tstv1-gz", {
      op: "session.error",
      error: "compressible-content-block-".repeat(120),
    });
    const gzFrame = sentCompressed[gzStart];
    const plainFrame = sentPlain[plainStart];
    assert(gzFrame instanceof Uint8Array);
    assertEquals(typeof plainFrame, "string");
    assertEquals(
      new TextDecoder().decode(gunzipSync(gzFrame)),
      plainFrame as string,
    );
  } finally {
    connections.close();
    await requests.coordinator.stop();
    await db.close();
  }
});
