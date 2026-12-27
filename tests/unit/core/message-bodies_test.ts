// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals, assertStrictEquals } from "@std/assert";
import type { Message } from "@otk/protocol";
import {
  deliverBodies,
  messageBodyDigest,
} from "../../../core/features/message-bodies.ts";

const message = (id: string, title?: string): Message => ({
  id,
  sessionID: "s",
  role: "context",
  time: { created: 1 },
  parts: title ? [{ kind: "file", id: "f", name: title, mime: "a/b" }] : [],
});

Deno.test("a body digest is stable across the wire and changes with any content", () => {
  const body = message("a", "one");
  assertEquals(
    messageBodyDigest(JSON.parse(JSON.stringify(body))),
    messageBodyDigest(body),
  );
  assertNotEquals(
    messageBodyDigest(message("a", "two")),
    messageBodyDigest(body),
  );
  assertEquals(messageBodyDigest(body).length, 22);
});

Deno.test("delivery leaves an unaware reader's page alone and each reply stands on its own", () => {
  const page = { items: [message("a"), message("b")], older: null };
  assertStrictEquals(deliverBodies(page, undefined), page);

  const known = [["a", messageBodyDigest(page.items[0])]] as const;
  const early = deliverBodies(page, known);
  const final = deliverBodies(page, known);
  assertEquals(early.items.map(({ id }) => id), ["b"]);
  // The early copy may have been lost, so the final one still carries "b".
  assertEquals(final, early);
  assertEquals(final.older, null);

  const digests = deliverBodies(page, []);
  assertEquals(digests.items, page.items);
  assertEquals(
    (digests as typeof digests & { bodies: unknown[] }).bodies.length,
    2,
  );
});
