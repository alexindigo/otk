// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { WorkerReaderConnection } from "../../../core/digest/reader-connection.ts";
import { joinReaderWorker } from "../../../core/digest/reader-join.ts";
import { openReaderStorage } from "../../../core/digest/reader-storage.ts";

Deno.test("reader transport resolves, resumes, reads, cancels and joins a real isolate", async function testWorker() {
  const dataDir = await Deno.makeTempDir();
  const reports: (string | undefined)[] = [];
  const waiting = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const changed = Promise.withResolvers<void>();
  const connection = new WorkerReaderConnection(
    new Worker(
      new URL("../../fixtures/unit/contract-reader-worker.ts", import.meta.url),
      { type: "module" },
    ),
    {
      name: "fixture-reader",
      generation: 3,
      setup: { directory: "/native" },
      dataDir,
      report(input) {
        reports.push(input.cursor);
        if (input.cursor === "waiting") waiting.resolve();
        if (input.cursor === "cancelled") cancelled.resolve();
      },
      sourceChanged() {
        changed.resolve();
      },
    },
  );
  const { signal } = new AbortController();
  try {
    assertEquals(
      await connection.scan({ cursor: "old", budget: { items: 1 } }, signal),
      { cursor: "next", done: false },
    );
    assertEquals(
      await connection.read({ member: "history.entry", input: {} }, signal),
      {
        served: true,
        value: {
          generation: 3,
          setup: { directory: "/native" },
          record: { value: "old" },
        },
      },
    );
    await connection.read({ member: "source", input: null }, signal);
    await changed.promise;
    const abort = new AbortController();
    const pending = connection.read(
      { member: "hang", input: null },
      abort.signal,
    );
    await waiting.promise;
    abort.abort();
    await assertRejects(() => pending, DOMException);
    await cancelled.promise;
    assertEquals(reports, ["next", "waiting", "cancelled"]);
    assertEquals(
      await joinReaderWorker(connection.close(), connection),
      "joined",
    );
    const persisted = openReaderStorage(dataDir);
    try {
      assertEquals(await persisted.storage.get({ key: "closed" }, { signal }), {
        value: true,
      });
    } finally {
      await persisted.close();
    }
  } finally {
    connection.terminate();
    await Deno.remove(dataDir, { recursive: true });
  }
});
