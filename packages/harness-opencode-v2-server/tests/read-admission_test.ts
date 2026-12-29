// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { test } from "../../../tests/support/resources.ts";
import { sessionReadLane } from "../adapter.ts";
import { pendingReconcileLane } from "../pending.ts";
import { ReadAdmission } from "../read-admission.ts";

test("spare native I/O capacity admits an urgent read without retiring its peer", async () => {
  let preempted = false;
  const admission = new ReadAdmission(() => {
    preempted = true;
  }, 2);
  const signal = new AbortController().signal;
  const optional = await admission.acquire(
    signal,
    false,
    undefined,
    "interactive",
  );
  const urgent = await admission.acquire(
    signal,
    true,
    undefined,
    "interactive",
  );
  assertEquals(preempted, false);
  urgent();
  optional();
});

test("the shared native scheduler admits identity while a history page holds its lane", async () => {
  const admission = new ReadAdmission();
  const bulk = new AbortController(), small = new AbortController();
  const release = await admission.acquire(bulk.signal, true, undefined, "bulk");
  try {
    const queued = admission.acquire(bulk.signal, true, undefined, "bulk");
    const settled = Promise.allSettled([queued]);
    const read = await admission.acquire(
      small.signal,
      true,
      undefined,
      "interactive",
    );
    read();
    bulk.abort();
    assertEquals((await settled)[0].status, "rejected");
  } finally {
    release();
  }
});

test("2.407 sessionReadLane and pendingReconcileLane isolate background metadata/inventory reconciliation from control sends", () => {
  assertEquals(sessionReadLane("send"), "control");
  assertEquals(sessionReadLane("metadata"), "activity");
  assertEquals(sessionReadLane("interactive"), "interactive");
  assertEquals(pendingReconcileLane(), "activity");
});
