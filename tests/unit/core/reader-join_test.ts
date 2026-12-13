// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { joinReaderWorker } from "../../../core/digest/reader-join.ts";

Deno.test("reader join terminates only a non-cooperative or failed worker", async function testJoin() {
  let terminated = 0;
  const worker = {
    terminate() {
      terminated++;
    },
  };
  const accepting = Promise.withResolvers<void>();
  const joined = joinReaderWorker(accepting.promise, worker);
  assertEquals(terminated, 0);
  accepting.resolve();
  assertEquals(await joined, "joined");
  assertEquals(terminated, 0);

  const pending = Promise.withResolvers<void>();
  assertEquals(
    await joinReaderWorker(pending.promise, worker, 0),
    "terminated",
  );
  assertEquals(terminated, 1);
  pending.resolve();

  await assertRejects(
    () =>
      joinReaderWorker(
        Promise.reject(new Error("worker failed")),
        worker,
      ),
    Error,
    "worker failed",
  );
  assertEquals(terminated, 2);
});
