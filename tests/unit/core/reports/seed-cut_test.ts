// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { SeedCut } from "../../../../core/reports/bridge.ts";

Deno.test("synchronous seeds publish their authority in the same turn", async () => {
  const cut = new SeedCut(), order: string[] = [];
  cut.after(undefined, () => order.push("authority"));
  assertEquals(order, ["authority"]);
  await cut.settled();
});

Deno.test("authority waits for asynchronous seed installation", async () => {
  const cut = new SeedCut(), order: string[] = [];
  const hold = Promise.withResolvers<void>();
  cut.after(
    hold.promise.then(() => {
      order.push("seeded");
    }),
    () => order.push("authority"),
  );
  await Promise.resolve();
  assertEquals(order, []);
  hold.resolve();
  await cut.settled();
  assertEquals(order, ["seeded", "authority"]);
});

Deno.test("later reports stay ordered behind a pending installation", async () => {
  const cut = new SeedCut(), order: string[] = [];
  const hold = Promise.withResolvers<void>();
  cut.after(hold.promise, () => order.push("first"));
  cut.after(undefined, () => order.push("second"));
  assertEquals(order, []);
  hold.resolve();
  await cut.settled();
  assertEquals(order, ["first", "second"]);
});

Deno.test("a failed installation does not strand later publication", async () => {
  const cut = new SeedCut(), order: string[] = [];
  cut.after(Promise.reject(new Error("store closed")), () => order.push("a"));
  await cut.settled();
  assertEquals(order, ["a"]);
});
