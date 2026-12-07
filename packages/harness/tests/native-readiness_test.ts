// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { NativeReadiness } from "../native-readiness.ts";

Deno.test("a native permit wait exposes its lane before any exchange starts", async () => {
  const permit = Promise.withResolvers<() => void>();
  const work = Promise.withResolvers<string>();
  const waits: unknown[] = [];
  let released = false;
  const readiness = new NativeReadiness(
    (value, join, permitLane?: string) => {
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
