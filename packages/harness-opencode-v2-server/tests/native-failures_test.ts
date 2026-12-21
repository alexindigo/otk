// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  publicFailureReason,
  V2FailureCause,
  V2OperationFailure,
} from "../native-failures.ts";

Deno.test("native failure facts redact private reasons and keep correlation across wrappers", function nativeFailureFacts() {
  const reason = "provider account refused the request";
  assertEquals(publicFailureReason(reason), reason);
  const privateReason = "provider echo: fixture-only-value";
  assert(
    !publicFailureReason(privateReason, ["fixture-only-value"]).includes(
      "fixture-only-value",
    ),
  );
  const cause = new V2FailureCause(privateReason, {
    reason: "authorization: fixture",
    status: 401,
  });
  const initial = new V2OperationFailure("rejected", "native.rejected", cause);
  const rewrapped = new V2OperationFailure(
    "rejected",
    "native.rejected",
    initial,
  );
  assertEquals(rewrapped.diagnosticID, initial.diagnosticID);
  assertEquals(rewrapped.facts, {
    reason: "The native reason contains credential data and is not shown",
    status: 401,
  });
});
