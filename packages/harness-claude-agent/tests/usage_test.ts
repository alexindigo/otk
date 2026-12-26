// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { storedConversation } from "../messages.ts";
import { CostMeter, turnUsage } from "../usage.ts";

Deno.test("only a known difference is a cost", () => {
  const known = new CostMeter(0);
  assertEquals([known.take(2), known.take(5)], [2, 3]);
  assertEquals(known.take(1), undefined, "the total was reset");
  assertEquals(known.take(4), 3);
  assertEquals(known.take(undefined), undefined);
  assertEquals(new CostMeter().take(7), undefined);
});

Deno.test("the usage of a turn is its own model calls", () => {
  const user = (uuid: string) => ({
    type: "user",
    uuid,
    message: { content: "go" },
  });
  const reply = (id: string) => ({
    type: "assistant",
    uuid: `f-${id}`,
    message: {
      id,
      model: "m",
      content: [{ type: "tool_use", id: `t-${id}`, name: "Bash" }],
      usage: { input_tokens: 1, output_tokens: 2 },
    },
  });
  const { messages } = storedConversation([
    user("u1"),
    reply("m1"),
    reply("m2"),
    user("u2"),
    reply("m3"),
  ]);
  const { calls } = turnUsage(messages, "u1");
  assertEquals(calls.map(({ id }) => id), ["m1", "m2"]);
  assertEquals([calls[0].tokens.output, calls[0].cost], [2, undefined]);
  assertEquals(calls[0].tools, [{ id: "t-m1", name: "Bash" }]);
});
