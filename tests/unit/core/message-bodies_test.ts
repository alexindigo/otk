// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStrictEquals,
} from "@std/assert";
import type { Message, Part } from "@otk/protocol";
import {
  CollapsedPartCache,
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

Deno.test("deliverBodies collapses bulky completed tools before hashing so known digests match collapsed wire bodies", () => {
  const bigTool: Message = {
    id: "m-tool",
    sessionID: "s",
    role: "assistant",
    agent: "build",
    model: { provider: "p", model: "m" },
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    interrupted: false,
    time: { created: 1, completed: 2 },
    parts: [{
      kind: "tool",
      id: "p1",
      call: {
        tool: "bash",
        callID: "c1",
        status: "completed",
        command: "cat large.txt",
        output: "payload\n".repeat(400),
        time: { start: 1, end: 2 },
      },
    }],
  };
  const page = { items: [bigTool], older: null };
  const collapsed: [string, Part][] = [];
  const first = deliverBodies(page, [], {
    collapseTools: true,
    onCollapsed: (messageID, part) => collapsed.push([messageID, part]),
  }) as typeof page & { bodies: [string, string][] };

  assertEquals(collapsed.length, 1);
  assertEquals(collapsed[0][0], "m-tool");
  assert(first.items[0].parts[0].kind === "tool");
  assertEquals(first.items[0].parts[0].call.collapsed, true);
  assertEquals(first.bodies.length, 1);
  assertEquals(first.bodies[0][1], messageBodyDigest(first.items[0]));

  // Re-delivering with the digest from the collapsed wire body omits the message!
  const second = deliverBodies(page, first.bodies, {
    collapseTools: true,
  }) as typeof page & { bodies: [string, string][] };
  assertEquals(second.items, []);
  assertEquals(second.bodies, first.bodies);
});

Deno.test("CollapsedPartCache evicts least-recently-used entries by count and byte budget", () => {
  const part = (id: string, text: string): Part => ({
    kind: "tool",
    id,
    call: {
      tool: "bash",
      callID: id,
      status: "completed",
      command: "echo",
      output: text,
      time: { start: 1, end: 2 },
    },
  });
  const cache = new CollapsedPartCache(2, 10_000);
  cache.set("s1", "m1", part("p1", "a".repeat(100)));
  cache.set("s1", "m1", part("p2", "b".repeat(100)));
  assertEquals(cache.size, 2);
  // Touch p1 so p2 becomes oldest.
  assert(cache.get("s1", "m1", "p1"));
  cache.set("s1", "m1", part("p3", "c".repeat(100)));
  assertEquals(cache.size, 2);
  assert(cache.get("s1", "m1", "p1"));
  assertEquals(cache.get("s1", "m1", "p2"), undefined);
  assert(cache.get("s1", "m1", "p3"));
  cache.clear();
  assertEquals(cache.size, 0);
  assertEquals(cache.bytes, 0);
});
