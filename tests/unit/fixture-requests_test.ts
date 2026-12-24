// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionMetadata } from "@otk/protocol";
import { fixtureRequestFacts } from "../support/core-backend.ts";

const attention: SessionMetadata["attention"] = {
  permissions: 0,
  questions: 1,
  childPermissions: 0,
  childQuestions: 0,
};

Deno.test("publishing one request kind keeps the freshness of the omitted kinds", () => {
  const stale = { keys: ["q"], fresh: false };
  const split = fixtureRequestFacts({
    attention,
    activity: { questions: stale, forms: { keys: [], fresh: false } },
  }, { forms: ["f"] });
  assertEquals(split.activity?.questions, stale);
  assertEquals(split.activity?.forms, { keys: ["f"], fresh: true });
  assertEquals(split.attention.questions, 2);
  const legacy = fixtureRequestFacts(
    { attention, activity: { inputs: stale } },
    { forms: ["f"] },
  );
  assertEquals(legacy.activity?.questions, stale);
});
