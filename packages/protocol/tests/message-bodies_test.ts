// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import {
  type Message,
  messageBodyDigests,
  omitKnownBodies,
  restoreKnownBodies,
} from "../mod.ts";

const message = (id: string, text = id): Message => ({
  id,
  sessionID: "s",
  role: "user",
  time: { created: 1 },
  parts: [{
    id: `${id}-p`,
    kind: "text",
    synthetic: false,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text }] }],
  }],
});
const digest = (value: Message) => JSON.stringify(value);

Deno.test("known bodies are named in order and only changed ones are sent", () => {
  const held = [message("a"), message("b"), message("c")];
  const known = new Map(held.map((row) => [row.id, digest(row)]));
  const page = [message("b"), message("c", "edited"), message("d")];
  const reply = omitKnownBodies(page, known, digest);
  assertEquals(reply.items.map(({ id }) => id), ["c", "d"]);
  assertEquals(reply.bodies.map(([id]) => id), ["b", "c", "d"]);

  const restored = restoreKnownBodies(
    reply.items,
    reply.bodies,
    (id, value) => held.find((row) => row.id === id && digest(row) === value),
  );
  assertEquals(restored, page);
  assertStrictEquals(restored![0], held[1]);
});

Deno.test("a body that is no longer held refuses the page instead of leaving a hole", () => {
  const reply = omitKnownBodies(
    [message("a"), message("b")],
    new Map([["a", digest(message("a"))]]),
    digest,
  );
  assertEquals(
    restoreKnownBodies(reply.items, reply.bodies, () => undefined),
    undefined,
  );
});

Deno.test("a reply without digests is complete by itself", () => {
  const page = [message("a")];
  assertEquals(restoreKnownBodies(page, undefined, () => undefined), page);
});

Deno.test("held lists are bounded and rejected whole when malformed", () => {
  assertEquals(messageBodyDigests([], 2), []);
  assertEquals(messageBodyDigests([["a", "1"], ["b", "2"]], 2), [
    ["a", "1"],
    ["b", "2"],
  ]);
  for (
    const invalid of [
      undefined,
      {},
      [["a", "1"], ["b", "2"], ["c", "3"]],
      [["a"]],
      [["", "1"]],
      [["a", ""]],
      [["a", 1]],
      [["a", "x".repeat(129)]],
      [["a", "1"], "b"],
    ]
  ) assertEquals(messageBodyDigests(invalid, 2), undefined);
});
