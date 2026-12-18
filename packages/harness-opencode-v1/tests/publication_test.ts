// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { HarnessSink } from "@otk/harness";
import { connectionPublication } from "../publication.ts";

Deno.test("connection publication ports permanently drop every publication after their own abort", () => {
  const calls: string[] = [], controller = new AbortController();
  const target: HarnessSink & {
    error(value: { code: string; message: string }): void;
  } = {
    error: () => calls.push("error"),
    connection: () => calls.push("connection"),
    indexReset: () => calls.push("reset"),
    indexUpsert: () => calls.push("upsert"),
    indexRemove: () => calls.push("remove"),
    content: () => calls.push("content"),
    heldContent: () => calls.push("held content"),
    heldRepair: () => calls.push("held repair"),
    bootstrapComplete: () => calls.push("bootstrap"),
    invalidate: () => calls.push("invalidated"),
  };
  const old = connectionPublication(target, controller.signal);
  const publish = (sink: HarnessSink) => {
    sink.connection("connected");
    sink.indexReset([]);
    sink.indexRemove("s");
    sink.indexUpsert({
      id: "s",
      projectID: "p",
      directory: "/p",
      title: "s",
      archived: false,
      status: "idle",
      timeCreated: 1,
      timeUpdated: 1,
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    sink.content("s", { op: "todo.set", items: [] });
    sink.heldContent?.("s", { op: "message.remove", messageID: "m" });
    sink.heldRepair?.("s", { kind: "message", messageID: "m" });
    sink.bootstrapComplete();
    sink.invalidate({ version: { generation: 1, revision: 0 } });
    (sink as typeof target).error?.({
      code: "inventory",
      message: "Safe inventory failure",
    });
  };
  publish(old);
  assertEquals(calls.length, 10);
  controller.abort();
  const replacement = connectionPublication(
    target,
    new AbortController().signal,
  );
  publish(old);
  assertEquals(calls.length, 10);
  publish(replacement);
  assertEquals(calls.length, 20);
  publish(old);
  assertEquals(calls.length, 20);
});

Deno.test("V1 joins seed publication and fences a page after connection retirement", async function joinsProjectSeeds() {
  const controller = new AbortController();
  const held = Promise.withResolvers<void>();
  const witnessed: boolean[] = [];
  const target: HarnessSink = {
    connection() {},
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    content() {},
    invalidate() {},
    bootstrapComplete() {},
    async projectSeeds(_rows, current) {
      witnessed.push(current!());
      await held.promise;
      witnessed.push(current!());
    },
  };
  const sink = connectionPublication(target, controller.signal);
  const joined = sink.projectSeeds?.([]);
  assertEquals(joined instanceof Promise, true);
  assertEquals(witnessed, [true]);
  controller.abort();
  held.resolve();
  await joined;
  assertEquals(sink.projectSeeds?.([]), undefined);
  assertEquals(witnessed, [true, false]);
});
