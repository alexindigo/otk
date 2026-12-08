// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { catalogDeadlineFrom, ReadAdmission } from "@otk/harness";
import {
  admitBackgroundRead,
  requestLane,
} from "../../../core/requests/admission.ts";
import { ExecutionFailure } from "../../../core/requests/failures.ts";
import { digestReadLane } from "../../../core/digest/read-gate.ts";

Deno.test("admission class comes from effect policy, not from the wire", () => {
  for (const kind of ["native", "local", "prepared-local"] as const) {
    assertEquals(requestLane({ kind }), "action");
  }
  for (const kind of ["read", "lease"] as const) {
    assertEquals(requestLane({ kind }), "background");
    assertEquals(requestLane({ kind, foreground: true }), "foreground");
  }
  admitBackgroundRead("background", false);
  assertEquals(
    assertThrows(
      () => admitBackgroundRead("background", true),
      ExecutionFailure,
    ).failure.code,
    "request.capacity",
  );
});

Deno.test("demanded catalogs use a distinct permit, even for source proof", () => {
  assertEquals(digestReadLane("background", true, true), "catalog");
  assertEquals(digestReadLane("interactive", false, true), "background");
  assertEquals(digestReadLane("isolated", true, true), "isolated");
  assertEquals(digestReadLane("background", true), "interactive");
});

Deno.test("catalog admission retains configured foreground capacity beside held background", async () => {
  const admission = new ReadAdmission(undefined, 2);
  const signal = new AbortController().signal;
  const releases = await Promise.all([
    admission.acquire(signal, false, undefined, "background"),
    admission.acquire(signal, true, undefined, "catalog"),
    admission.acquire(signal, true, undefined, "catalog"),
  ]);
  for (const release of releases) release();
});

Deno.test("catalog deadline arms once on admission, not during queueing or after cancellation", () => {
  const scheduled: (() => void)[] = [];
  const canceled: unknown[] = [];
  const deadline = catalogDeadlineFrom(
    50,
    "acquisition expired",
    ((fn: () => void, ms: number) => {
      assertEquals(ms, 50);
      return scheduled.push(fn);
    }) as typeof setTimeout,
    (timer) => {
      canceled.push(timer);
    },
  );
  assertEquals(scheduled.length, 0);
  deadline.admit();
  deadline.admit();
  assertEquals(scheduled.length, 1);
  scheduled[0]();
  assertEquals(deadline.signal.reason.message, "acquisition expired");
  deadline.close();
  deadline.admit();
  assertEquals(scheduled.length, 1);
  assertEquals(canceled, [1]);
});
