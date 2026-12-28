// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { PROTOCOL_VERSION, type ServerFrame } from "@otk/protocol";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import {
  bootstrapFetch,
  fixtureRequests,
} from "../../../tests/support/request-wire.ts";
import {
  decodeWireFrame,
  SidecarConnection,
  supportsGzipFrames,
} from "../connection.ts";

async function gzipText(text: string): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([text]).stream().pipeThrough(
    new CompressionStream("gzip"),
  );
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

Deno.test("2.377: decodeWireFrame handles plain strings synchronously and inflates gzipped binary payloads", async () => {
  assertEquals(supportsGzipFrames(), true);
  assertEquals(decodeWireFrame('{"t":"ping"}'), '{"t":"ping"}');

  const payload = JSON.stringify({
    t: "inbox.snapshot",
    data: "summary-row-".repeat(300),
  });
  const compressed = await gzipText(payload);
  assert(compressed.byteLength < payload.length / 4);

  assertEquals(await decodeWireFrame(compressed.buffer), payload);
  assertEquals(await decodeWireFrame(compressed), payload);

  const padded = new Uint8Array(compressed.byteLength + 6);
  padded.set(compressed, 3);
  const sliced = padded.subarray(3, 3 + compressed.byteLength);
  assertEquals(await decodeWireFrame(sliced), payload);

  assertEquals(await decodeWireFrame(new Blob([compressed])), payload);
  assertThrows(() => decodeWireFrame(42), TypeError);
});

Deno.test("2.377: SidecarConnection negotiates gzip and preserves frame order across binary and text frames", async () => {
  let open!: () => void;
  let deliver!: (data: unknown) => void;
  const sent: string[] = [];
  const received: ServerFrame[] = [];
  let binaryType = "blob";

  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame(frame) {
      received.push(frame);
    },
  }, {
    fetcher: bootstrapFetch(),
    socket() {
      const socket = {
        get binaryType() {
          return binaryType;
        },
        set binaryType(value: string) {
          binaryType = value;
        },
        close() {},
        send(data: string) {
          sent.push(data);
        },
        readyState: WebSocket.OPEN,
      } as unknown as WebSocket;
      open = () => socket.onopen!(new Event("open"));
      deliver = (data) =>
        socket.onmessage!(new MessageEvent("message", { data }));
      return socket;
    },
  });

  try {
    await connection.connect();
    assertEquals(binaryType, "arraybuffer");
    open();
    const hello = JSON.parse(sent[0]);
    assertEquals(hello.t, "hello");
    assertEquals(hello.compress, "gzip");

    const welcomeJson = JSON.stringify({
      t: "welcome",
      protocol: PROTOCOL_VERSION,
      messages: fixtureMessagePolicy,
      requests: fixtureRequests(),
      sidecar: {
        build: "test",
        instance: "boot",
        version: "test",
        harness: {
          kind: "test",
          version: "1",
          url: "",
          capabilities: ["prompt"],
        },
      },
    });
    const compressedWelcome = await gzipText(welcomeJson);
    const harnessJson = JSON.stringify({ t: "harness", state: "connected" });

    // Deliver compressed welcome followed immediately by plain-text harness.
    // The plain-text frame must queue behind the async gzip decode so welcome
    // is applied first and harness is not dropped as pre-welcome.
    deliver(compressedWelcome.buffer);
    deliver(harnessJson);

    for (let i = 0; i < 40 && received.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assertEquals(
      received.map((frame) => frame.t),
      ["welcome", "harness"],
    );
  } finally {
    connection.stop();
  }
});
