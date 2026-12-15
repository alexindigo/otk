// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { Call, CreateReader } from "@otk/contract";
import type { DigestExecution } from "@otk/harness";
import {
  ReaderExecution,
  resolveReader,
} from "../../../core/digest/reader-execution.ts";

const turn: DigestExecution = {
  priority: "background",
  workms: 0,
  wait(readiness) {
    return Promise.resolve(readiness);
  },
  join(readiness) {
    return Promise.resolve(readiness);
  },
  charge() {},
};

Deno.test("worker composition resolves only its registered reader names", function testResolution() {
  const createReader: CreateReader = () => {
    throw new Error("not invoked by resolution");
  };
  const readers = [{ name: "test", createReader }];
  assertEquals(resolveReader(readers, "test"), createReader);
  assertThrows(() => resolveReader(readers, "./test.ts"), Error);
  assertThrows(() => resolveReader([...readers, ...readers], "test"), Error);
});

Deno.test("reader scan yields through the host and close joins aborted calls", async function testExecution() {
  const events: string[] = [];
  const ready = Promise.withResolvers<void>();
  const owner = new ReaderExecution(
    function create({ setup, host }) {
      assertEquals(setup, { revision: 5 });
      assertEquals(host.generation, 1);
      return {
        async scan(input, call) {
          assertEquals(input, { cursor: "resume", budget: { items: 1 } });
          host.report({ cursor: "admitted" });
          await call.operation!.wait({ until: ready.promise });
          events.push(`scan:${call.signal.aborted}`);
          host.report({ cursor: "retired" });
          host.sourceChanged({ reason: "old source" });
          return { cursor: "next", done: false };
        },
        close(input, call) {
          assertEquals(input, {});
          assertEquals(call.signal.aborted, false);
          events.push("close");
          return Promise.resolve();
        },
      };
    },
    { revision: 5 },
    {
      generation: 1,
      dataDir: "/unused",
      storage: {
        get: () => Promise.resolve({}),
        put: () => Promise.resolve({}),
        delete: () => Promise.resolve({}),
        scan: () => Promise.resolve({ items: [] }),
        batch: () => Promise.resolve({}),
      },
      log() {},
      report(input) {
        events.push(`report:${input.cursor}`);
      },
      sourceChanged() {
        events.push("sourceChanged");
      },
    },
  );
  const { signal } = new AbortController();
  assertEquals(
    await owner.read({ member: "history.entry", input: {} }, signal, turn),
    {
      served: false,
    },
  );
  const scan = owner.scan({ cursor: "resume", budget: { items: 1 } }, signal, {
    ...turn,
    wait(readiness) {
      events.push("wait");
      return Promise.resolve(readiness);
    },
  });
  const call: Call = { signal };
  const closing = owner.close(call);
  assertEquals(closing, owner.close(call));
  assertEquals(events, ["report:admitted", "wait"]);
  ready.resolve();
  await assertRejects(() => scan, DOMException);
  await closing;
  assertEquals(events, ["report:admitted", "wait", "scan:true", "close"]);
});
