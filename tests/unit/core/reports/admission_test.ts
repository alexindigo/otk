// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { ReadAdmission } from "@otk/harness";
import { hostedAdmission } from "../../../../core/reports/admission.ts";

Deno.test("hosted admission shares native permits and releases a lease once", async function testSharedPermit() {
  const owner = new ReadAdmission();
  const signal = new AbortController().signal;
  let releases = 0;
  const admission = hostedAdmission(async function acquire(owned, lane) {
    const release = await owner.acquire(owned, true, undefined, lane);
    return function releaseNative() {
      releases++;
      release();
    };
  });
  const existing = await owner.acquire(signal, true, undefined, "interactive");
  let granted = false;
  const queued = admission.acquire({ lane: "foreground" }, { signal }).then(
    function received(lease) {
      granted = true;
      return lease;
    },
  );
  await Promise.resolve();
  assertEquals(granted, false);
  existing();
  const lease = await queued;
  assertEquals(granted, true);
  lease.release();
  lease.release();
  assertEquals(releases, 1);
});

Deno.test("hosted admission cancels a waiting lease without taking the native permit", async function testAbortPermit() {
  const owner = new ReadAdmission();
  const admission = hostedAdmission(function acquire(signal, lane) {
    return owner.acquire(signal, true, undefined, lane);
  });
  const ownerSignal = new AbortController().signal;
  const held = await owner.acquire(ownerSignal, true, undefined, "background");
  const controller = new AbortController();
  const cancelled = admission.acquire({ lane: "background" }, {
    signal: controller.signal,
  });
  try {
    controller.abort();
    await assertRejects(() => cancelled, DOMException, "aborted");
  } finally {
    held();
  }
  const next = await admission.acquire({ lane: "background" }, {
    signal: ownerSignal,
  });
  next.release();
});
