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
