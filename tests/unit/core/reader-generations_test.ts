// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { ReaderGenerations } from "../../../core/digest/reader-generations.ts";

Deno.test("reader advances bounded scans with the cursor from the previous batch", async function testCursor() {
  const completed = Promise.withResolvers<void>();
  const cursors: (string | undefined)[] = [];
  const owner = new ReaderGenerations({
    name: "test-reader",
    capability: { setup: () => Promise.resolve({ setup: null }) },
    scanBudget: { items: 2 },
    spawn() {
      return {
        scan(input) {
          cursors.push(input.cursor);
          assertEquals(input.budget, { items: 2 });
          if (input.cursor === undefined) {
            return Promise.resolve({ cursor: "next", done: false });
          }
          completed.resolve();
          return Promise.resolve({ done: true });
        },
        read: () => Promise.resolve({ served: false }),
        close: () => Promise.resolve(),
        terminate() {
          throw new Error("cooperative reader must not be terminated");
        },
      };
    },
    report() {},
    diagnostic: completed.reject,
  });
  await owner.replace();
  await completed.promise;
  await owner.stop();
  assertEquals(cursors, [undefined, "next"]);
});

Deno.test("replacement fences reports and reads and joins before creating the next reader", async function testReplacement() {
  type Options = ConstructorParameters<typeof ReaderGenerations>[0];
  type Spawn = Parameters<Options["spawn"]>[0];
  const connections: Spawn[] = [], reported: string[] = [];
  const close = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  const result = Promise.withResolvers<{ served: true; value: unknown }>();
  const calls: string[] = [];
  const owner = new ReaderGenerations({
    name: "test-reader",
    capability: {
      setup() {
        calls.push("setup");
        return Promise.resolve({ setup: { location: "/native" } });
      },
      reads: ["history.entry"],
    },
    spawn(input) {
      connections.push(input);
      calls.push(`spawn:${input.generation}`);
      return {
        scan(input) {
          assertEquals(input, { cursor: "resume", budget: { items: 2 } });
          return Promise.resolve({
            cursor: `batch:${input.cursor}`,
            done: true,
          });
        },
        read() {
          reading.resolve();
          return result.promise;
        },
        close() {
          calls.push(`close:${input.generation}`);
          return close.promise;
        },
        terminate() {
          throw new Error("cooperative reader must not be terminated");
        },
      };
    },
    report(input) {
      reported.push(input.cursor!);
    },
    diagnostic(error) {
      throw error;
    },
  });
  await owner.replace();
  assertEquals(connections[0].setup, { location: "/native" });
  assertEquals(connections[0].name, "test-reader");
  const { signal } = new AbortController();
  assertEquals(
    await owner.scan({ cursor: "resume", budget: { items: 2 } }, signal),
    { cursor: "batch:resume", done: true },
  );
  assertEquals(await owner.read({ member: "other", input: {} }, signal), {
    served: false,
  });
  const read = owner.read({ member: "history.entry", input: {} }, signal);
  await reading.promise;
  connections[0].report({ cursor: "first" });
  connections[0].sourceChanged();
  connections[0].report({ cursor: "discard" });
  connections[0].sourceChanged();
  result.resolve({ served: true, value: "old" });
  assertEquals(await read, { served: false });
  assertEquals(calls, ["setup", "spawn:1", "close:1"]);
  close.resolve();
  assertEquals(
    await owner.read({ member: "history.entry", input: {} }, signal),
    {
      served: true,
      value: "old",
    },
  );
  connections[1].report({ cursor: "second" });
  assertEquals(reported, ["first", "second"]);
  await owner.stop();
  assertEquals(calls, [
    "setup",
    "spawn:1",
    "close:1",
    "setup",
    "spawn:2",
    "close:2",
  ]);
});

Deno.test("reader replacement preserves caller cancellation and real read errors", async function testCancellation() {
  const life = new AbortController();
  const cancelled = new DOMException("Caller cancelled", "AbortError");
  const started = Promise.withResolvers<void>();
  const failed = new Error("Native read failed");
  const owner = new ReaderGenerations({
    name: "test-reader",
    capability: {
      setup: () => Promise.resolve({ setup: null }),
      reads: ["history.entry"],
    },
    spawn() {
      return {
        read({ input }, signal) {
          if (input === "error") return Promise.reject(failed);
          signal.throwIfAborted();
          started.resolve();
          return new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        },
        close: () => Promise.resolve(),
        terminate() {
          throw new Error("cooperative reader must not be terminated");
        },
      };
    },
    report() {},
    diagnostic(error) {
      throw error;
    },
  });
  try {
    await owner.replace();
    const failure = await assertRejects(() =>
      owner.read({ member: "history.entry", input: "error" }, life.signal)
    );
    assertEquals(failure, failed);
    const reading = owner.read(
      { member: "history.entry", input: {} },
      life.signal,
    );
    await started.promise;
    life.abort(cancelled);
    await owner.replace();
    const aborted = await assertRejects(() => reading, DOMException);
    assertEquals(aborted, cancelled);
  } finally {
    await owner.stop();
  }
});

Deno.test("reader stop terminates after a missed join and does not wait for cancelled setup", async function testStop() {
  const opened = Promise.withResolvers<void>();
  const never = Promise.withResolvers<never>();
  const options: ConstructorParameters<typeof ReaderGenerations>[0] = {
    name: "test-reader",
    capability: {
      setup() {
        opened.resolve();
        return never.promise;
      },
    },
    spawn() {
      throw new Error("Setup did not complete");
    },
    report() {},
    diagnostic(error) {
      throw error;
    },
    joinTimeoutMs: 0,
  };
  const stopped = new ReaderGenerations(options);
  const replacing = stopped.replace();
  await opened.promise;
  await stopped.stop();
  await replacing;

  const outcomes: string[] = [];
  const running = new ReaderGenerations({
    ...options,
    capability: { setup: () => Promise.resolve({ setup: null }) },
    spawn() {
      return {
        read: () => Promise.resolve({ served: false }),
        close: () => never.promise,
        terminate() {
          outcomes.push("terminated");
        },
      };
    },
    diagnostic(error) {
      outcomes.push(String(error));
    },
  });
  await running.replace();
  const joined = running.stop();
  assertEquals(joined, running.stop());
  await joined;
  assertEquals(outcomes, ["terminated", "Error: Reader shutdown timed out"]);
});
