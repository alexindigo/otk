// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { sameHistory } from "../history.ts";

Deno.test("native recall deduplicates agent and file identity in native order", function testHistoryEquivalence() {
  const file = {
    kind: "file",
    source: "history",
    messageID: "native",
    partID: "file:0",
    name: "attachment",
    mime: "text/plain",
    size: 10,
  } as const;
  const agent = { kind: "agent", name: "worker" } as const;
  const first = {
    input: "prompt",
    mode: "normal" as const,
    time: 1,
    parts: [file, agent],
  };
  assertEquals(sameHistory(undefined, first), false);
  assertEquals(
    sameHistory(first, {
      ...first,
      time: 2,
      parts: [{ ...file, name: "updated" }, agent],
    }),
    true,
  );
  assertEquals(sameHistory(first, { ...first, parts: [agent, file] }), false);
  assertEquals(
    sameHistory(first, {
      ...first,
      parts: [{ ...file, partID: "file:1" }, agent],
    }),
    false,
  );
});
