// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { activityFact, failureFact } from "../activity.ts";
import { encodeID } from "../ids.ts";

const id = encodeID("11111111-1111-4111-8111-111111111111");
const task = { id: "b", kind: "shell" as const, title: "Serve" };

Deno.test("a turn is busy, background work alone is listed but not busy", () => {
  const busy = activityFact(id, { run: { id: "r", at: 1 }, tasks: [task] });
  assertEquals([busy.state, busy.work?.keys], ["busy", ["r", "b"]]);
  const waiting = activityFact(id, { tasks: [task] });
  assertEquals([waiting.state, waiting.work?.keys], ["idle", ["b"]]);
});

Deno.test("an ended turn carries its outcome, a retry its reason", () => {
  const terminal = { at: 2, runID: "r", outcome: "failed" as const };
  const failed = activityFact(id, { terminal, cause: "no" });
  assertEquals(
    [failed.state, failed.outcome, failed.cause, failed.terminal?.runID],
    ["ended", "error", "no", "r"],
  );
  const retry = activityFact(id, {
    run: { id: "r", at: 1 },
    retry: { attempt: 2, cause: "overloaded" },
  });
  assertEquals([retry.state, retry.attempt, retry.cause], [
    "retrying",
    2,
    "overloaded",
  ]);
});

Deno.test("a failure without a message is a cleared failure", () => {
  assertEquals(failureFact(3).observations, []);
  assertEquals(failureFact(4, "no").observations[0].message, "no");
});
