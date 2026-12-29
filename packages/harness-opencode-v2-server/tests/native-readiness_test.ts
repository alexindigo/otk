// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { awaitSignal, NativeReadiness } from "../native-readiness.ts";

Deno.test("a native permit wait exposes its lane before any exchange starts", async () => {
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
  const result = readiness.run(new AbortController().signal, () => {
    waits.push("exchange");
    return work.promise;
  }, "background");
  const before = [...waits];
  permit.resolve(() => {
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

Deno.test("awaitSignal and NativeReadiness reject promptly on abort even if admission stalls and release late grants once", async () => {
  const stalled = Promise.withResolvers<() => void>();
  const controller = new AbortController();
  const reason = new DOMException("generation lost", "AbortError");
  const raced = awaitSignal(stalled.promise, controller.signal);
  controller.abort(reason);
  assertEquals(await assertRejects(() => raced, DOMException), reason);

  const latePermit = Promise.withResolvers<() => void>();
  const cancel = new AbortController();
  let releases = 0;
  let ran = false;
  const readiness = new NativeReadiness(
    (value) => value,
    () => latePermit.promise,
  );
  const pending = readiness.run(
    cancel.signal,
    () => {
      ran = true;
      return Promise.resolve("never");
    },
    "interactive",
  );
  cancel.abort(reason);
  assertEquals(await assertRejects(() => pending, DOMException), reason);
  assertEquals(ran, false);
  latePermit.resolve(() => {
    releases++;
  });
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(releases, 1);
  stalled.resolve(() => {});
});

Deno.test("awaitSignal observes rejected work on already-aborted signals and preserves late permit release", async () => {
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

    const immediate = Promise.reject(new Error("reader already aborted"));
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
    lateReject.reject(new Error("late reader rejection"));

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
