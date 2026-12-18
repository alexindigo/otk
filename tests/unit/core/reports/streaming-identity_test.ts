// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { refreshStreamingIdentity } from "../../../../core/reports/bridge.ts";

Deno.test("a reported reasoning end clock refreshes the streaming identity", () => {
  assertEquals(
    refreshStreamingIdentity(
      { kind: "reasoning", id: "r", time: { start: 10 } },
      { kind: "reasoning", id: "r", time: { start: 10, end: 40 } },
    ),
    { kind: "reasoning", id: "r", time: { start: 10, end: 40 } },
  );
});

Deno.test("a fact for another part never replaces the streaming identity", () => {
  const buffered = {
    kind: "reasoning" as const,
    id: "r",
    time: { start: 10 },
  };
  assertEquals(
    refreshStreamingIdentity(buffered, {
      kind: "reasoning",
      id: "other",
      time: { start: 10, end: 40 },
    }),
    buffered,
  );
  assertEquals(
    refreshStreamingIdentity(buffered, {
      kind: "text",
      id: "r",
      synthetic: false,
    }),
    buffered,
  );
});
