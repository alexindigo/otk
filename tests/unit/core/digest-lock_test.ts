// SPDX-License-Identifier: LGPL-3.0-only
import { DatabaseSync } from "node:sqlite";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { DigestDb, digestMigrations } from "@otk/store";
import { tempDir, test } from "../../support/resources.ts";
import {
  sqliteBusy,
  sqliteRetry,
  sqliteRetryDelayMs,
} from "../../../core/digest/sqlite-lock.ts";
import {
  DEFAULT_READER_STORAGE_BUSY,
  openReaderStorage,
} from "../../../core/digest/reader-storage.ts";
import { dispatchReader } from "../../../core/digest/reader-dispatch.ts";
import type { ReaderReply } from "../../../core/digest/reader-wire.ts";
import type { CreateReader } from "@otk/contract";
import { DigestScheduler } from "@otk/harness";
import { bounded } from "../../support/resources.ts";

test("SQLite contention is a fail-fast readiness condition with a stable busy code", async () => {
  const root = await tempDir("dl-");
  const db = new DigestDb(root, [digestMigrations], { busyms: 0 });
  const contender = new DatabaseSync(root + "/digest.db");
  try {
    assertEquals(
      db.connection.prepare("PRAGMA busy_timeout").get()!.timeout,
      0,
    );
    contender.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    let error: unknown;
    try {
      db.connection.exec("BEGIN IMMEDIATE");
    } catch (cause) {
      error = cause;
    }
    const elapsed = performance.now() - start;
    assert(error instanceof Error);
    console.info("SQLite lock readiness", {
      elapsed,
      fields: Object.fromEntries(
        Object.getOwnPropertyNames(error).filter((key) => key !== "stack").map(
          (key) => [key, Reflect.get(error, key)],
        ),
      ),
    });
    assertEquals(sqliteBusy(error), true);
    assertEquals(sqliteBusy(new Error("database is locked")), false);
    assertEquals(
      sqliteBusy(
        Object.assign(new Error("SQL syntax error"), {
          code: "ERR_SQLITE_ERROR",
        }),
      ),
      false,
    );
    console.info("SQLite fail-fast lock elapsed (ms)", elapsed);
  } finally {
    if (contender.isTransaction) contender.exec("ROLLBACK");
    contender.close();
    await db.close();
  }
});

test("SQLite retry delay uses bounded full jitter, exponential growth and the remaining budget", () => {
  assertEquals(sqliteRetryDelayMs(0, 50, 1000, () => 1), 50);
  assertEquals(sqliteRetryDelayMs(1, 50, 1000, () => 1), 100);
  assertEquals(sqliteRetryDelayMs(5, 50, 1000, () => 1), 500);
  assertEquals(sqliteRetryDelayMs(99, 50, 1000, () => 0.5), 250);
  assertEquals(sqliteRetryDelayMs(99, 50, 3, () => 1), 3);
  assertEquals(sqliteRetryDelayMs(1, 50, 0, () => 1), 0);
  assertEquals(sqliteRetryDelayMs(1, 50, 1000, () => -1), 1);
  assertEquals(sqliteRetryDelayMs(1, 50, 1000, () => 2), 100);
  assertEquals(sqliteRetryDelayMs(1, 0, 1000, () => 1), 2);
  assertEquals(sqliteRetryDelayMs(5, 1000, 5000, () => 1), 1000);
});

test("SQLite retries extended and wrapped contention while yielding through the wait port", async () => {
  for (const errcode of [261, 517, 773, 262]) {
    const cause = new Error("wrapped", { cause: { errcode } });
    assert(sqliteBusy(cause));
    let attempts = 0, waits = 0;
    assertEquals(
      await sqliteRetry(
        () => {
          if (++attempts === 1) throw cause;
          return "committed";
        },
        new AbortController().signal,
        { busyms: 1000, retryms: 1 },
        async (value) => {
          waits++;
          return await value;
        },
        () => 0,
      ),
      "committed",
    );
    assertEquals([attempts, waits], [2, 1]);
  }
});

test("reader storage defaults to busy retries but supports explicit opt-out", async () => {
  assertEquals(DEFAULT_READER_STORAGE_BUSY, { busyms: 5000, retryms: 50 });
  const root = await tempDir("reader-default-busy-");
  let blocker: DatabaseSync | undefined;
  let waits = 0;
  const area = openReaderStorage(root, {
    async wait(value) {
      waits++;
      blocker!.exec("ROLLBACK");
      return await value;
    },
  });
  const noRetry = openReaderStorage(root, { busy: false });
  const defaults = openReaderStorage(root);
  try {
    blocker = new DatabaseSync(root + "/otk.db");
    blocker.exec("BEGIN IMMEDIATE");
    const call = { signal: new AbortController().signal };
    await assertRejects(() =>
      noRetry.storage.put({ key: "no", value: true }, call)
    );
    await area.storage.put({ key: "yes", value: true }, call);
    assertEquals(waits, 1);
    assertEquals(await area.storage.get({ key: "yes" }, call), { value: true });
    blocker.exec("BEGIN IMMEDIATE");
    const pending = defaults.storage.put({ key: "default", value: true }, call);
    // The first fail-fast attempt has yielded; release before its retry resumes.
    blocker.exec("ROLLBACK");
    await pending;
    assertEquals(await defaults.storage.get({ key: "default" }, call), {
      value: true,
    });
  } finally {
    if (blocker?.isTransaction) blocker.exec("ROLLBACK");
    blocker?.close();
    await defaults.close();
    await noRetry.close();
    await area.close();
  }
});

function readerDispatchFixture(
  openStorage: typeof openReaderStorage,
  createReader: CreateReader = () => ({
    scan: () => Promise.resolve({ done: true }),
    read: () => Promise.resolve("value"),
    close: () => Promise.resolve(),
  }),
) {
  const messages: ReaderReply[] = [];
  const ready = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  const replies = Promise.withResolvers<void>();
  const receive = dispatchReader({
    composition: [{ name: "test-reader", createReader }],
    openStorage,
    startBusy: { busyms: 1000, retryms: 1 },
    execute(priority, signal, task) {
      return task(signal, {
        priority,
        workms: 0,
        wait: (value) => Promise.resolve(value),
        join: (value) => Promise.resolve(value),
        charge() {},
      });
    },
    post(message) {
      messages.push(message);
      if (message.t === "ready") ready.resolve();
      if (message.t === "closed") closed.resolve();
      if (message.t === "failed") failed.resolve();
      if (
        messages.filter((reply) => reply.t === "scan" || reply.t === "read")
          .length === 2
      ) replies.resolve();
    },
    log() {},
    exit() {},
  });
  function start() {
    receive({
      t: "start",
      generation: 1,
      name: "test-reader",
      setup: {},
      dataDir: "unused",
    });
  }
  return { receive, start, messages, ready, closed, failed, replies };
}

test("reader dispatch queues scan and read behind open-time busy retry", async () => {
  const root = await tempDir("reader-open-busy-");
  let attempts = 0;
  const fixture = readerDispatchFixture(() => {
    if (++attempts === 1) throw { errcode: 5 };
    return openReaderStorage(root);
  });
  try {
    fixture.start();
    fixture.receive({ t: "scan", id: 1, input: { budget: { items: 1 } } });
    fixture.receive({
      t: "read",
      id: 2,
      input: { member: "test", input: null },
    });
    await bounded("queued reader replies", fixture.replies.promise, 2000);
    assertEquals(attempts, 2);
    assertEquals(fixture.messages.map((message) => message.t), [
      "ready",
      "scan",
      "read",
    ]);
  } finally {
    fixture.receive({ t: "close" });
    await fixture.closed.promise;
  }
});

test("reader dispatch cancels queued requests while opening and closes without another open", async () => {
  const root = await tempDir("reader-cancel-open-");
  let attempts = 0;
  const fixture = readerDispatchFixture(() => {
    if (++attempts === 1) throw { errcode: 517 };
    return openReaderStorage(root);
  });
  fixture.start();
  fixture.receive({ t: "read", id: 1, input: { member: "test", input: null } });
  fixture.receive({ t: "cancel", id: 1 });
  await fixture.ready.promise;
  fixture.receive({ t: "close" });
  await fixture.closed.promise;
  assertEquals(fixture.messages.map((message) => message.t), [
    "ready",
    "closed",
  ]);

  attempts = 0;
  const closing = readerDispatchFixture(() => {
    attempts++;
    throw { errcode: 5 };
  });
  closing.start();
  closing.receive({ t: "scan", id: 2, input: { budget: { items: 1 } } });
  closing.receive({ t: "close" });
  await closing.closed.promise;
  assertEquals(attempts, 1);
  assertEquals(closing.messages, [{ t: "closed" }]);
});

test("reader dispatch closes successfully opened storage on construction failure or close-before-ready", async () => {
  const root = await tempDir("reader-failed-create-");
  for (const throws of [true, false]) {
    let closes = 0;
    const fixture = readerDispatchFixture(() => {
      const opened = openReaderStorage(root);
      return {
        storage: opened.storage,
        async close() {
          closes++;
          await opened.close();
        },
      };
    }, () => {
      throw new Error("reader construction failed");
    });
    fixture.start();
    if (throws) await fixture.failed.promise;
    fixture.receive({ t: "close" });
    await fixture.closed.promise;
    assertEquals(closes, 1);
    assertEquals(
      fixture.messages.some((message) => message.t === "ready"),
      false,
    );
  }
});

test("a lock-starved writer yields to an essential SQLite read and resumes after permission returns", async () => {
  const root = await tempDir("dy-");
  const db = new DigestDb(root, [digestMigrations], { busyms: 0 });
  db.connection.exec("CREATE TABLE fixture_lock(value INTEGER)");
  const blocker = new DatabaseSync(root + "/digest.db");
  const policy = {
    batch: 2,
    slicems: 8,
    cpu: 1,
    memoryreserve: 1,
    maxpending: 2,
    idlems: 1,
    parallel: 3,
    background: false,
    publishrows: 2,
    retryms: 10,
    busyms: 1000,
  };
  const scheduler = new DigestScheduler(policy, {
    freeMemory: () => 1000,
    sleep: () => Promise.resolve(),
  });
  const controller = new AbortController();
  let done = false;
  blocker.exec("BEGIN IMMEDIATE");
  const write = scheduler.execute(
    (signal, execution) =>
      sqliteRetry(
        () => {
          db.connection.prepare("INSERT INTO fixture_lock VALUES(1)").run();
        },
        signal,
        policy,
        (readiness) => execution.wait(readiness),
      ),
    controller.signal,
    "background",
  );
  const outcome = write.finally(() => {
    done = true;
  });
  void outcome.catch(() => {});
  try {
    await bounded("lock wait releases execution", scheduler.tick(), 200);
    const essential = scheduler.execute(
      () =>
        Promise.resolve(Number(
          db.connection.prepare("SELECT count(*) n FROM fixture_lock").get()!.n,
        )),
      controller.signal,
    );
    await scheduler.tick();
    assertEquals(
      await bounded("essential read during lock wait", essential, 200),
      0,
    );
    assertEquals(done, false);
    blocker.exec("ROLLBACK");
    await bounded(
      "lock readiness resumes writer",
      (async () => {
        while (!done) {
          await scheduler.tick();
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        await outcome;
      })(),
      500,
    );
    assertEquals(
      db.connection.prepare("SELECT count(*) n FROM fixture_lock").get()!.n,
      1,
    );
  } finally {
    if (blocker.isTransaction) blocker.exec("ROLLBACK");
    controller.abort();
    await scheduler.stop();
    await outcome.catch(() => {});
    blocker.close();
    await db.close();
  }
});
