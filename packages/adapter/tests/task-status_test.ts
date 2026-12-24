// SPDX-License-Identifier: LGPL-3.0-only
import { isOpenTaskStatus, turnTaskStatus } from "../task-status.ts";

function assertEquals(actual: unknown, expected: unknown, label = "") {
  if (actual !== expected) {
    throw new Error(`${label} expected ${expected}, got ${actual}`);
  }
}

Deno.test("only known settled task statuses are closed; unknown ones stay open", () => {
  for (const status of ["completed", "failed", "cancelled", "interrupted"]) {
    assertEquals(isOpenTaskStatus(status), false, status);
  }
  for (const status of ["pending", "running", "paused", "waiting-on-user"]) {
    assertEquals(isOpenTaskStatus(status), true, status);
  }
});

Deno.test("turn outcomes map to settled task statuses with an interrupted fallback", () => {
  assertEquals(turnTaskStatus("completed"), "completed");
  assertEquals(turnTaskStatus("interrupted"), "interrupted");
  assertEquals(turnTaskStatus("failed"), "failed");
  assertEquals(turnTaskStatus("refused"), "failed");
  assertEquals(turnTaskStatus("timed-out"), "interrupted");
  assertEquals(isOpenTaskStatus(turnTaskStatus("timed-out")), false);
});
