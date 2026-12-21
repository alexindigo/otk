// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { ReadAdmission } from "@otk/harness";
import { hostedAdmission } from "../../../../core/reports/admission.ts";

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
