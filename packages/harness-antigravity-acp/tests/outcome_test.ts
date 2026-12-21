// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { failureState, nextRevision, turnFailure } from "../outcome.ts";

Deno.test("ACP refusal reports quota while cancellation and ordinary replies do not fail", () => {
  assertEquals(turnFailure("refusal", undefined), {
    kind: "quota",
    message: "Antigravity refused the turn because quota is exhausted.",
    status: 429,
  });
  assertEquals(turnFailure("cancelled", "QUOTA_EXHAUSTED"), undefined);
  assertEquals(turnFailure("end_turn", "Done."), undefined);
  assertEquals(
    turnFailure("end_turn", "The log said QUOTA_EXHAUSTED."),
    undefined,
  );
  assertEquals(
    turnFailure("end_turn", "Example:\nAntigravity error: ..."),
    undefined,
  );
  assertEquals(turnFailure(undefined, "Antigravity error: ..."), undefined);
});

Deno.test("ACP only classifies anchored harness banners on end_turn", () => {
  for (
    const banner of [
      "QUOTA_EXHAUSTED: renew later",
      "Error: Quota exhausted",
      "Error: QUOTA_EXHAUSTED",
    ]
  ) assertEquals(turnFailure("end_turn", banner)?.kind, "quota");
  for (
    const banner of [
      "Antigravity error: ...",
      "Antigravity request failed: ...",
    ]
  ) {
    assertEquals(turnFailure("end_turn", banner)?.kind, "native");
  }
});

Deno.test("ACP failure observations and explicit clears have increasing revisions", () => {
  const revision = nextRevision(100, 100);
  assertEquals(revision, 101);
  assertEquals(nextRevision(revision, 99), 102);
  assertEquals(nextRevision(revision, 500), 500);
  const failure = failureState(revision, turnFailure("refusal", undefined));
  assertEquals(failure, {
    revision: 101,
    observations: [{
      id: "acp:failure:101",
      source: "event",
      kind: "quota",
      message: "Antigravity refused the turn because quota is exhausted.",
      status: 429,
    }],
  });
  assertEquals(failureState(nextRevision(revision, 100)), {
    revision: 102,
    observations: [],
  });
});
