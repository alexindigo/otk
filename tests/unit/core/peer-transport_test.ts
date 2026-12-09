// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { peerAddress, type PeerStream } from "../../../core/peers/transport.ts";
import { WebSocketPeerTransport } from "../../../core/peers/websocket.ts";

Deno.test("Peer addresses are only host:port authorities", function () {
  assertEquals(peerAddress(" node.test:4096 "), "node.test:4096");
  assertEquals(peerAddress("[fd00::1]:80"), "[fd00::1]:80");
  assertEquals(peerAddress("10.0.0.2:1"), "10.0.0.2:1");
  for (
    const bad of [
      "localhost",
      "localhost:0",
      "localhost:65536",
      "http://host:80",
      "user@host:80",
      "host:80/api/peer",
      "a b:80",
      "host:80?x=1",
      "host:80#x",
    ]
  ) {
    assertThrows(function reject() {
      peerAddress(bad);
    });
  }
});

Deno.test("WebSocket transport supplies duplex streams and refuses unsolicited ingress", async function () {
  const transport = new WebSocketPeerTransport();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    function serve(request) {
      return transport.upgrade(request);
    },
  );
  const address = `127.0.0.1:${server.addr.port}`;
  let outbound: PeerStream | undefined;
  let incoming: PeerStream | undefined;
  try {
    const unavailable = await fetch(`http://${address}/api/peer`);
    await unavailable.body?.cancel();
    assertEquals(unavailable.status, 404);
    const revoke = transport.accept(function receive(stream) {
      incoming = stream;
      stream.send("from holder");
    });
    const browser = await fetch(`http://${address}/api/peer`, {
      headers: { Origin: "https://browser.example" },
    });
    await browser.body?.cancel();
    assertEquals(browser.status, 403);
    outbound = await transport.dial(address, AbortSignal.timeout(5_000));
    assertEquals(await outbound.receive(), "from holder");
    outbound.send("from dialer");
    assertEquals(await incoming?.receive(), "from dialer");
    const remoteClosed = Promise.withResolvers<void>();
    incoming?.closed.addEventListener("abort", () => remoteClosed.resolve(), {
      once: true,
    });
    outbound.close();
    await remoteClosed.promise;
    assertEquals(await incoming?.receive(), undefined);
    revoke();
    const disabled = await fetch(`http://${address}/api/peer`);
    await disabled.body?.cancel();
    assertEquals(disabled.status, 404);
  } finally {
    outbound?.close();
    incoming?.close();
    await server.shutdown();
  }
});
