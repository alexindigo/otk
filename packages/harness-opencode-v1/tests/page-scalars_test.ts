// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { decodeScalarPage, scalarFacts } from "../page-scalars.ts";

Deno.test("V1 scalar witnesses preserve the exact cutoff and reject malformed boundaries", function testScalarWitness() {
  const page = {
    session: "opcv1-session",
    epoch: "native-generation",
    cutoff: "rollback",
    turns: ["prompt"],
    oldest: { messageID: "earlier", created: 20 },
    next: "older",
  };
  assertEquals(decodeScalarPage(JSON.stringify(page)), page);
  assertEquals(
    decodeScalarPage(JSON.stringify({ ...page, cutoff: 1 })),
    undefined,
  );
  assertEquals(
    decodeScalarPage(
      JSON.stringify({ ...page, oldest: { messageID: "earlier" } }),
    ),
    undefined,
  );
  assertEquals(decodeScalarPage("{"), undefined);
});

Deno.test("V1 scalar page facts retain prompt selection and exact reply ranges", function testNativeScalars() {
  const model = { provider: "p", model: "m" };
  const boundary = {
    turnID: "prompt",
    firstID: "reply",
    lastID: "reply",
    complete: true,
  };
  assertEquals(
    scalarFacts({
      prompt: { id: "prompt", agent: "plan", model, variant: "low" },
      boundaries: [boundary],
    }),
    {
      activePrompt: {
        messageID: "prompt",
        agent: "plan",
        model,
        variant: "low",
      },
      replyRanges: [boundary],
      questionSteps: undefined,
    },
  );
});
