// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { NativeReadiness } from "../readiness.ts";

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
