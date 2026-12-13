// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { publishAfterJoin } from "../../../core/ready-join.ts";

Deno.test("readiness without joined work publishes in the same turn", () => {
  const published: string[] = [];
  assertEquals(
    publishAfterJoin(undefined, () => true, () => published.push("ready")),
    undefined,
  );
  assertEquals(published, ["ready"]);
});

Deno.test("readiness waits for the restoration joined to its cut", async () => {
  const published: string[] = [];
  const restore = Promise.withResolvers<void>();
  const done = publishAfterJoin(
    restore.promise.then(() => {
      published.push("restored");
    }),
    () => true,
    () => published.push("ready"),
  );
  await Promise.resolve();
  assertEquals(published, []);
  restore.resolve();
  await done;
  assertEquals(published, ["restored", "ready"]);
});

Deno.test("a superseded readiness edge never publishes", async () => {
  const published: string[] = [];
  let edge = 1;
  const restore = Promise.withResolvers<void>();
  const done = publishAfterJoin(
    restore.promise,
    () => edge === 1,
    () => published.push("ready"),
  );
  edge = 2;
  restore.resolve();
  await done;
  assertEquals(published, []);
});

Deno.test("failed restoration does not withhold readiness", async () => {
  const published: string[] = [];
  await publishAfterJoin(
    Promise.reject(new Error("digest closed")),
    () => true,
    () => published.push("ready"),
  );
  assertEquals(published, ["ready"]);
});
