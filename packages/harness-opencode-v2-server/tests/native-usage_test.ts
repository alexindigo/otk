// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  attachNativeUsageTools,
  collectNativeUsageCalls,
} from "../native-usage.ts";
import type { ScalarMessage } from "../transcript-reads.ts";

function call(
  id: string,
  seq: number,
  order?: number,
  turnID = "prompt",
): ScalarMessage {
  return {
    id,
    type: "assistant",
    seq,
    created: seq,
    usage: {
      id,
      sourceOrder: order,
      turnID,
      model: { provider: "native", model: "fixture" },
      cost: null,
      tokens: {
        input: 0,
        output: null,
        reasoning: null,
        cache: { read: 0, write: null },
      },
      completed: false,
      time: { start: seq },
      tools: [{ id: "z", name: "original" }],
    },
  };
}

Deno.test("V2 native usage preserves sequence and the legacy clock fallback", () => {
  const rows = [
    call("new", 1, 5),
    call("old", 2, 4),
    call("excluded", 0, 3, "other"),
  ];
  assertEquals(
    collectNativeUsageCalls(rows, "prompt", false).map(({ id }) => id),
    [
      "old",
      "new",
    ],
  );
  const old = [call("b", 1), call("later", 2), call("a", 1)];
  assertEquals(
    collectNativeUsageCalls(old, "prompt", false).map(({ id }) => id),
    [
      "a",
      "b",
      "later",
    ],
  );
});

Deno.test("V2 usage adds exact tool labels without changing persistent call input", () => {
  const row = call("native", 1);
  const calls = collectNativeUsageCalls([row], "prompt", false);
  attachNativeUsageTools(calls, [
    { messageID: "other", tool: { id: "bad", name: "ignore" } },
    { messageID: "native", tool: { id: "z", name: "renamed" } },
    { messageID: "native", tool: { id: "a", name: "first" } },
  ]);
  assertEquals(calls[0].tools, [
    { id: "a", name: "first" },
    { id: "z", name: "renamed" },
  ]);
  assertEquals(row.usage?.tools, [{ id: "z", name: "original" }]);
});
