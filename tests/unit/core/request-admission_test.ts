// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { catalogDeadlineFrom, ReadAdmission } from "@otk/harness";
import {
  isTranscriptRead,
  requestLane,
} from "../../../core/requests/admission.ts";
import { digestReadLane } from "../../../core/digest/read-gate.ts";

Deno.test("admission class comes from effect policy, not from the wire", () => {
  for (const kind of ["native", "local", "prepared-local"] as const) {
    assertEquals(requestLane({ kind }), "action");
  }
  for (const kind of ["read", "lease"] as const) {
    assertEquals(requestLane({ kind }), "background");
    assertEquals(requestLane({ kind, foreground: true }), "foreground");
  }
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

Deno.test("held activity inventory and background reads leave control admission available", async function activityInventoryAdmission() {
  const admission = new ReadAdmission();
  const signal = new AbortController().signal;
  assertEquals(digestReadLane("activity", false), "activity");
  const releaseHistory = await admission.acquire(
    signal,
    false,
    undefined,
    "background",
  );
  const releaseActivity = await admission.acquire(
    signal,
    true,
    undefined,
    "activity",
  );
  const releaseControl = await admission.acquire(
    signal,
    true,
    undefined,
    digestReadLane("control", true),
  );
  releaseControl();
  releaseActivity();
  releaseHistory();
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

Deno.test("T' message pages and history bodies share admission, not reconciliation", () => {
  assertEquals(isTranscriptRead("session.messages"), true);
  assertEquals(isTranscriptRead("history.messages"), true);
  assertEquals(isTranscriptRead("storage.reconcile"), false);
});

Deno.test("local tasks.list uses interactive foreground read admission", () => {
  assertEquals(
    requestLane({ kind: "read" }, { method: "tasks.list" }),
    "foreground",
  );
  assertEquals(
    requestLane({ kind: "read" }, {
      method: "tasks.list",
      selected: "tstv1-selected",
    }),
    "foreground",
  );
});
