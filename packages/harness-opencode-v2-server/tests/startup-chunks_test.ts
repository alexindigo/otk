// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { applyStartupChunks } from "../startup-chunks.ts";

Deno.test("startup publishes a full packet, yields and never publishes a retired packet", async () => {
  const controller = new AbortController();
  const released = Promise.withResolvers<void>();
  const parked = Promise.withResolvers<void>();
  const events: (readonly number[] | string)[] = [];
  const applying = applyStartupChunks(
    [1, 2, 3],
    2,
    controller.signal,
    (rows) => events.push(rows),
    () => {
      parked.resolve();
      return released.promise;
    },
  );
  await parked.promise;
  events.push("interactive");
  controller.abort();
  released.resolve();
  await assertRejects(() => applying, DOMException);
  assertEquals(events, [[1, 2], "interactive"]);
});
