// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { awaitSignal, NativeReadiness } from "../readiness.ts";

Deno.test("a V1 native permit wait exposes its lane before the exchange", async function testNativePermitWait() {
  const permit = Promise.withResolvers<() => void>();
  const work = Promise.withResolvers<string>();
  const waits: unknown[] = [];
  let released = false;
  const readiness = new NativeReadiness(
    (value, join, permitLane) => {
      waits.push([join, permitLane]);
      return value;
    },
    () => permit.promise,
  );
  const result = readiness.run(
    new AbortController().signal,
    function exchange() {
      waits.push("exchange");
      return work.promise;
    },
    "background",
  );
  const before = [...waits];
  permit.resolve(function release() {
    released = true;
  });
  work.resolve("response");
  assertEquals(await result, "response");
  assertEquals(released, true);
  assertEquals(before, [[undefined, "background"]]);
  assertEquals(waits, [
    [undefined, "background"],
    "exchange",
    [undefined, undefined],
    [true, undefined],
  ]);
});

Deno.test("awaitSignal aborts a stalled V1 permit wait and NativeReadiness releases a late grant once", async function testAbortStalledPermit() {
  const late = Promise.withResolvers<() => void>();
  const cancel = new AbortController();
  const reason = new DOMException("aborted", "AbortError");
  const direct = awaitSignal(late.promise, cancel.signal);
  let releases = 0;
  const readiness = new NativeReadiness((value) => value, () => late.promise);
  const run = readiness.run(
    cancel.signal,
    () => Promise.resolve("ok"),
    "interactive",
  );
  cancel.abort(reason);
  assertEquals(await assertRejects(() => direct, DOMException), reason);
  assertEquals(await assertRejects(() => run, DOMException), reason);
  late.resolve(() => {
    releases++;
  });
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(releases, 1);
});

Deno.test("awaitSignal observes rejected work on already-aborted V1 signals and preserves late permit release", async function testAbortedSignalObservesRejections() {
  const unhandled: unknown[] = [];
  const observe = (event: PromiseRejectionEvent) => {
    unhandled.push(event.reason);
    event.preventDefault();
  };
  globalThis.addEventListener("unhandledrejection", observe);
  try {
    const aborted = new AbortController();
    const reason = new DOMException("already aborted", "AbortError");
    aborted.abort(reason);

    const immediate = Promise.reject(new Error("permit rejected"));
    assertEquals(
      await assertRejects(
        () => awaitSignal(immediate, aborted.signal),
        DOMException,
      ),
      reason,
    );

    const lateReject = Promise.withResolvers<string>();
    assertEquals(
      await assertRejects(
        () => awaitSignal(lateReject.promise, aborted.signal),
        DOMException,
      ),
      reason,
    );
    lateReject.reject(new Error("late rejection"));

    const lateGrant = Promise.withResolvers<() => void>();
    let releases = 0;
    const readiness = new NativeReadiness(
      (value) => value,
      () => lateGrant.promise,
    );
    assertEquals(
      await assertRejects(
        () =>
          readiness.run(
            aborted.signal,
            () => Promise.resolve("never"),
            "interactive",
          ),
        DOMException,
      ),
      reason,
    );
    lateGrant.resolve(() => {
      releases++;
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(releases, 1);
    assertEquals(unhandled, []);
  } finally {
    globalThis.removeEventListener("unhandledrejection", observe);
  }
});
