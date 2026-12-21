// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { promptTokens } from "../usage.ts";

Deno.test("ACP usage counters are disjoint and default absent optional counters to zero", () => {
  assertEquals(
    promptTokens({
      inputTokens: 100,
      outputTokens: 50,
      thoughtTokens: 20,
      cachedReadTokens: 400,
    }),
    {
      input: 100,
      output: 30,
      reasoning: 20,
      cache: { read: 400, write: 0 },
    },
  );
  assertEquals(
    promptTokens({
      inputTokens: 1,
      outputTokens: 3,
      thoughtTokens: 10,
      cachedWriteTokens: 2,
    }),
    {
      input: 1,
      output: 0,
      reasoning: 3,
      cache: { read: 0, write: 2 },
    },
  );
  assertEquals(promptTokens({ inputTokens: 0, outputTokens: 0 }), {
    input: 0,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  });
});

Deno.test("ACP rejects an entire usage record if a required or present counter is invalid", () => {
  for (
    const missing of [null, 8, [], {}, { inputTokens: 1 }, { outputTokens: 1 }]
  ) {
    assertEquals(promptTokens(missing), undefined);
  }
  for (
    const counter of [
      "inputTokens",
      "outputTokens",
      "thoughtTokens",
      "cachedReadTokens",
      "cachedWriteTokens",
    ]
  ) {
    for (const invalid of [-1, 0.5, "7", null, Number.MAX_SAFE_INTEGER + 1]) {
      assertEquals(
        promptTokens({
          inputTokens: 1,
          outputTokens: 2,
          [counter]: invalid,
        }),
        undefined,
        `${counter}: ${invalid}`,
      );
    }
  }
});
