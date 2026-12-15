// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type ContextMessage,
  type PublicFailure,
  storedHandoffDeferral,
} from "@otk/protocol";

/** Observe how the host classifies persisted native failure records. */
export function storedDeferralCases(
  requestFailureRecord: (
    sessionID: string,
    failure: PublicFailure,
    created: number,
  ) => ContextMessage,
): void {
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
      storedHandoffDeferral(requestFailureRecord("ses_x", deferral, 1)),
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
        storedHandoffDeferral(requestFailureRecord("ses_x", failure, 1)),
        false,
      );
    }
  });
}
