// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { decodePeerMessage, type PeerMessage } from "../peers.ts";

const id = "bce943f1-9009-4d43-acc5-1dea343ef6a2";
const fingerprint = `SHA256:${"x".repeat(43)}`;
const hello: PeerMessage = { t: "hello", version: 1, id, label: "holder" };

Deno.test("peer codec accepts only the versioned signing link messages", function () {
  const messages: PeerMessage[] = [
    hello,
    {
      t: "offers",
      keys: [{ fingerprint, publicKey: "AAAA", label: "work", online: true }],
    },
    { t: "ping", id },
    { t: "pong", id },
    {
      t: "sign",
      id,
      key: { holderID: id, fingerprint },
      data: "AA==",
      flags: 0,
    },
    { t: "signature", id, signature: "AA==" },
    { t: "signature", id, signature: null },
  ];
  for (const message of messages) {
    assertEquals(decodePeerMessage(JSON.stringify(message)), message);
  }
});

Deno.test("peer codec rejects unknown, malformed and oversized messages", function () {
  for (
    const message of [
      { t: "rpc", method: "signing.state" },
      { ...hello, version: 2 },
      { ...hello, id: "not-an-installation-id" },
      { ...hello, label: "\nnot-a-label" },
      { ...hello, extra: true },
      {
        t: "offers",
        keys: [{
          fingerprint,
          publicKey: "AAAA",
          label: "x",
          online: true,
          holderID: id,
        }],
      },
      { t: "offers", keys: Array(257).fill(null) },
      {
        t: "sign",
        id,
        key: { holderID: id, fingerprint },
        data: "AA==",
        flags: -1,
      },
      { t: "signature", id, signature: "not base64" },
      null,
      [],
    ]
  ) {
    assertThrows(function reject() {
      decodePeerMessage(JSON.stringify(message));
    });
  }
  assertThrows(function badJSON() {
    decodePeerMessage("{");
  });
  assertThrows(function tooBig() {
    decodePeerMessage(" ".repeat(1024 * 1024 + 1));
  });
});
