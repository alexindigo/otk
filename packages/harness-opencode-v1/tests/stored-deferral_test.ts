// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 7 (2.279): a failure record this adapter stored for a busy prompt
// handoff before addendum 4 is read as the wait it was; native's own busy
// refusal and other refusals stay failure records.
import { assertEquals } from "@std/assert";
import type { PublicFailureFact as PublicFailure } from "@otk/contract";
import { storedHostedDeferral } from "../../../tests/support/wire-consumers.ts";
import { requestFailureRecord } from "../request-failure.ts";

/** The facts the adapter's generic wrapper wrote for a pre-POST busy. */
const deferral: PublicFailure = {
  code: "session.busy",
  retry: "new-intent",
  diagnosticID: "23fb3292",
  facts: {
    action: "session.prompt",
    origin: "composer",
    target: { sessionID: "ses_x", label: "README refresh" },
    outcome: "rejected",
  },
};

Deno.test("a stored busy handoff deferral is not a failure record", () => {
  assertEquals(
    storedHostedDeferral(requestFailureRecord("ses_x", deferral, 1)),
    true,
  );
});

Deno.test("native's busy refusal and other refusals stay failure records", () => {
  for (
    const failure of [
      { ...deferral, facts: { ...deferral.facts, status: 409 } },
      { ...deferral, code: "native.rejected" },
      { ...deferral, facts: { ...deferral.facts, action: "session.revert" } },
      { ...deferral, facts: { ...deferral.facts, origin: "api" as const } },
    ] as PublicFailure[]
  ) {
    assertEquals(
      storedHostedDeferral(requestFailureRecord("ses_x", failure, 1)),
      false,
    );
  }
});
