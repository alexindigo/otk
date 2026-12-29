// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { ReadAdmission } from "@otk/harness";
import {
  bypassesDigestWorkerAdmission,
  hostedAdmission,
} from "../../../../core/reports/admission.ts";

Deno.test("hosted admission shares its native slots and releases only once", async function testHostedAdmission() {
  const permits = new ReadAdmission();
  let releases = 0;
  const port = hostedAdmission(async function acquire(signal, lane) {
    const release = await permits.acquire(signal, true, undefined, lane);
    return function free() {
      releases++;
      release();
    };
  });
  const call = { signal: new AbortController().signal };
  const first = await port.acquire({ lane: "foreground" }, call);
  const cancel = new AbortController();
  const waiting = port.acquire({ lane: "foreground" }, {
    signal: cancel.signal,
  });
  cancel.abort();
  await assertRejects(() => waiting, DOMException, "aborted");
  assertEquals(releases, 0);
  first.release();
  first.release();
  assertEquals(releases, 1);
  const following = await port.acquire({ lane: "foreground" }, call);
  following.release();
  assertEquals(releases, 2);
});

Deno.test("hosted admission frees a permit granted concurrently with cancellation", async function testAdmissionCancellationRace() {
  const cancel = new AbortController();
  const grant = Promise.withResolvers<() => void>();
  let released = 0;
  const port = hostedAdmission(() => grant.promise);
  const waiting = port.acquire({ lane: "background" }, {
    signal: cancel.signal,
  });
  cancel.abort();
  grant.resolve(() => released++);
  await assertRejects(() => waiting, DOMException, "aborted");
  assertEquals(released, 1);
});

Deno.test("2.407 bypassesDigestWorkerAdmission isolates control and activity lanes on a per-instance main-thread gate", async function testMainThreadControlAndActivityAdmission() {
  assertEquals(bypassesDigestWorkerAdmission("control"), true);
  assertEquals(bypassesDigestWorkerAdmission("activity"), true);
  assertEquals(bypassesDigestWorkerAdmission("interactive"), false);
  assertEquals(bypassesDigestWorkerAdmission("background"), false);
  assertEquals(bypassesDigestWorkerAdmission("bulk"), false);
  assertEquals(bypassesDigestWorkerAdmission("catalog"), false);
  assertEquals(bypassesDigestWorkerAdmission("isolated"), false);

  let workerCalls = 0;
  const blockedWorker = () => {
    workerCalls++;
    return new Promise<() => void>(() => {});
  };
  const instanceA = hostedAdmission(blockedWorker);
  const instanceB = hostedAdmission(blockedWorker);
  const call = { signal: new AbortController().signal };

  // 4 concurrent control permits acquire on instanceA without touching the worker.
  const controlLeases = await Promise.all(
    Array.from(
      { length: 4 },
      () => instanceA.acquire({ lane: "control" }, call),
    ),
  );
  assertEquals(workerCalls, 0);

  // Activity lane on instanceA and control lane on instanceB are unaffected.
  const activityLease = await instanceA.acquire({ lane: "activity" }, call);
  const otherInstanceControl = await instanceB.acquire(
    { lane: "control" },
    call,
  );
  assertEquals(workerCalls, 0);
  activityLease.release();
  otherInstanceControl.release();

  // 5th control permit queues, aborts cleanly, and frees its waiter slot.
  const aborted = new AbortController();
  const fifth = instanceA.acquire({ lane: "control" }, {
    signal: aborted.signal,
  });
  aborted.abort();
  await assertRejects(() => fifth, DOMException, "aborted");

  // Releasing one slot allows the next control caller through immediately.
  controlLeases[0].release();
  const sixth = await instanceA.acquire({ lane: "control" }, call);
  sixth.release();
  for (const lease of controlLeases.slice(1)) lease.release();
  assertEquals(workerCalls, 0);
});
