// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch } from "@std/assert";
import { submissionCorrelation } from "../../../../core/reports/capability-data.ts";

Deno.test("Hosted submission identities keep native shape and order within the same clock", () => {
  const now = Date.now;
  const time = now() + 1000;
  Date.now = () => time;
  try {
    const first = submissionCorrelation(), second = submissionCorrelation();
    assertMatch(first, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    assertEquals(
      first.slice(4, 16),
      (BigInt(Date.now()) * 0x1000n + 1n).toString(16).slice(-12),
    );
    assert(second > first);
  } finally {
    Date.now = now;
  }
});
