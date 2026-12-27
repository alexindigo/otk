// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  DigestDb,
  OtkDb,
  StorageAvailability,
  StorageFailure,
} from "@otk/store";
import { test } from "../../../tests/support/resources.ts";
import {
  FALLBACK_WAL_AUTOCHECKPOINT,
  handleCheckpointWorkerFailure,
  openCheckpointConnection,
  restoreWalAutocheckpoint,
} from "../sqlite.ts";
import {
  checkpointedFrameDelta,
  type CheckpointWorkerError,
  type CheckpointWorkerIn,
  type CheckpointWorkerOut,
  createCheckpointStats,
  DEFAULT_BACKPRESSURE_BYTES,
  DEFAULT_BACKPRESSURE_FRAMES,
  DEFAULT_CHECKPOINT_FRAMES,
  DEFAULT_IDLE_MS,
  DEFAULT_IDLE_TRUNCATE_MS,
  DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
  DEFAULT_MAX_IDLE_RETRIES,
  DEFAULT_TRUNCATE_FRAMES,
  estimateWalFrames,
  evaluateCheckpointAction,
  nextIdleRetryDelay,
  parseCheckpointRow,
  resolveCheckpointConfig,
  serializeCheckpointError,
  shouldSpawnCheckpointWorker,
  shouldTruncateWal,
  supportsWalNoop,
  WalCheckpointController,
} from "../wal-checkpoint.ts";
import { fixture } from "./support.ts";

function walFileSize(root: string, filename = "otk.db"): number {
  try {
    return Deno.statSync(join(root, `${filename}-wal`)).size;
  } catch {
    return 0;
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  stepMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

test("supportsWalNoop gates PRAGMA wal_checkpoint(NOOP) on SQLite >= 3.51", () => {
  assertEquals(supportsWalNoop("3.50.4"), false);
  assertEquals(supportsWalNoop("3.45.0"), false);
  assertEquals(supportsWalNoop("2.99.0"), false);
  assertEquals(supportsWalNoop("invalid"), false);
  assertEquals(supportsWalNoop("3.51.0"), true);
  assertEquals(supportsWalNoop("3.53.2"), true);
  assertEquals(supportsWalNoop("4.0.0"), true);
});

test("estimateWalFrames computes frame count from WAL byte size and page size", () => {
  assertEquals(estimateWalFrames(0, 4096), 0);
  assertEquals(estimateWalFrames(32, 4096), 0);
  assertEquals(estimateWalFrames(32 + 4120 - 1, 4096), 0);
  assertEquals(estimateWalFrames(32 + 4120, 4096), 1);
  assertEquals(estimateWalFrames(32 + 1000 * 4120, 4096), 1000);
  assertEquals(estimateWalFrames(32 + 10 * (8192 + 24), 8192), 10);
  assertEquals(estimateWalFrames(10000, 0), 0);
  assertEquals(estimateWalFrames(Number.NaN, 4096), 0);
});

test("parseCheckpointRow and checkpointedFrameDelta normalize SQLite checkpoint rows", () => {
  assertEquals(parseCheckpointRow(undefined), {
    busy: 0,
    log: 0,
    checkpointed: 0,
  });
  assertEquals(parseCheckpointRow({ busy: 1, log: 1200, checkpointed: 900 }), {
    busy: 1,
    log: 1200,
    checkpointed: 900,
  });
  assertEquals(checkpointedFrameDelta(0, 0), 0);
  assertEquals(checkpointedFrameDelta(100, 350), 250);
  assertEquals(checkpointedFrameDelta(500, 120), 120);
  assertEquals(checkpointedFrameDelta(500, -1), 0);
  assertEquals(createCheckpointStats().passiveCalls, 0);
  assertEquals(createCheckpointStats().backpressureCount, 0);
});

test("shouldSpawnCheckpointWorker guards opt-in, memory paths and journal_mode", () => {
  assertEquals(shouldSpawnCheckpointWorker("/state/otk.db", "wal", true), true);
  assertEquals(shouldSpawnCheckpointWorker("/state/otk.db", "WAL", true), true);
  assertEquals(
    shouldSpawnCheckpointWorker("/state/otk.db", "wal", false),
    false,
  );
  assertEquals(
    shouldSpawnCheckpointWorker("/state/otk.db", "wal", undefined),
    false,
  );
  assertEquals(shouldSpawnCheckpointWorker(":memory:", "wal", true), false);
  assertEquals(
    shouldSpawnCheckpointWorker("file::memory:?cache=shared", "wal", true),
    false,
  );
  assertEquals(shouldSpawnCheckpointWorker("", "wal", true), false);
  assertEquals(
    shouldSpawnCheckpointWorker("/state/otk.db", "delete", true),
    false,
  );
  assertEquals(
    shouldSpawnCheckpointWorker("/state/otk.db", "memory", true),
    false,
  );
});

test("resolveCheckpointConfig fills defaults and rejects invalid bounds", () => {
  assertEquals(DEFAULT_JOURNAL_SIZE_LIMIT_BYTES, 67_108_864);
  assertEquals(DEFAULT_IDLE_TRUNCATE_MS, 500);
  assertEquals(resolveCheckpointConfig(), {
    checkpointFrames: DEFAULT_CHECKPOINT_FRAMES,
    truncateFrames: DEFAULT_TRUNCATE_FRAMES,
    journalSizeLimitBytes: DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
    idleMs: DEFAULT_IDLE_MS,
    idleTruncateMs: DEFAULT_IDLE_TRUNCATE_MS,
    backpressureFrames: DEFAULT_BACKPRESSURE_FRAMES,
    backpressureBytes: DEFAULT_BACKPRESSURE_BYTES,
    maxIdleRetries: DEFAULT_MAX_IDLE_RETRIES,
  });
  assertEquals(
    resolveCheckpointConfig({
      checkpointFrames: 250,
      idleMs: 50,
      idleTruncateMs: 250,
    }),
    {
      checkpointFrames: 250,
      truncateFrames: DEFAULT_TRUNCATE_FRAMES,
      journalSizeLimitBytes: DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
      idleMs: 50,
      idleTruncateMs: 250,
      backpressureFrames: DEFAULT_BACKPRESSURE_FRAMES,
      backpressureBytes: DEFAULT_BACKPRESSURE_BYTES,
      maxIdleRetries: DEFAULT_MAX_IDLE_RETRIES,
    },
  );
  assertThrows(
    () => resolveCheckpointConfig({ checkpointFrames: 0 }),
    TypeError,
  );
  assertThrows(
    () => resolveCheckpointConfig({ truncateFrames: -1 }),
    TypeError,
  );
  assertThrows(
    () => resolveCheckpointConfig({ journalSizeLimitBytes: -5 }),
    TypeError,
  );
  assertThrows(() => resolveCheckpointConfig({ idleMs: 0 }), TypeError);
  assertThrows(
    () => resolveCheckpointConfig({ idleTruncateMs: 0 }),
    TypeError,
  );
  assertThrows(
    () => resolveCheckpointConfig({ maxIdleRetries: -1 }),
    TypeError,
  );
});

test("evaluateCheckpointAction, shouldTruncateWal and nextIdleRetryDelay defer TRUNCATE until idle", () => {
  const cfg = resolveCheckpointConfig();

  // Below checkpoint threshold with NOOP support.
  const quiet = { busy: 0, log: 900, checkpointed: 200, walBytes: 4_000_000 };
  assertEquals(evaluateCheckpointAction(quiet, cfg, true, false), {
    runPassive: false,
    backpressure: false,
    oversized: false,
    uncheckpointed: 700,
  });
  assertEquals(shouldTruncateWal(quiet, cfg, false), false);
  assertEquals(shouldTruncateWal(quiet, cfg, true), false);
  assertEquals(nextIdleRetryDelay(quiet, cfg, 0, false), undefined);
  assertEquals(nextIdleRetryDelay(quiet, cfg, 0, true), undefined);

  // Without NOOP support, uncheckpointed falls back to total estimated log frames.
  const noNoop = { busy: 0, log: 1000, checkpointed: 900, walBytes: 4_200_000 };
  assertEquals(
    evaluateCheckpointAction(noNoop, cfg, false, false).runPassive,
    true,
  );
  assertEquals(
    evaluateCheckpointAction(noNoop, cfg, true, false).runPassive,
    false,
  );

  // Crossing truncateFrames requires checkpointed >= log before normal idle TRUNCATE.
  const pinned = {
    busy: 0,
    log: 5000,
    checkpointed: 4000,
    walBytes: 20_000_000,
  };
  assertEquals(shouldTruncateWal(pinned, cfg, false), false);
  assertEquals(shouldTruncateWal(pinned, cfg, true), false);
  assertEquals(
    nextIdleRetryDelay(pinned, cfg, 0, false),
    DEFAULT_IDLE_TRUNCATE_MS,
  );
  assertEquals(nextIdleRetryDelay(pinned, cfg, 1, true), DEFAULT_IDLE_MS);
  assertEquals(
    nextIdleRetryDelay(pinned, cfg, DEFAULT_MAX_IDLE_RETRIES, true),
    undefined,
  );

  // Fully checkpointed above truncateFrames defers TRUNCATE while active and triggers on idle.
  const readyTruncate = {
    busy: 0,
    log: 4096,
    checkpointed: 4096,
    walBytes: 17_000_000,
  };
  assertEquals(shouldTruncateWal(readyTruncate, cfg, false), false);
  assertEquals(shouldTruncateWal(readyTruncate, cfg, true), true);
  assertEquals(
    nextIdleRetryDelay(readyTruncate, cfg, 0, false),
    DEFAULT_IDLE_TRUNCATE_MS,
  );

  // Oversized WAL (>= 64 MiB) triggers PASSIVE while active and TRUNCATE once idle.
  const oversized = {
    busy: 0,
    log: 500,
    checkpointed: 500,
    walBytes: DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
  };
  assertEquals(
    evaluateCheckpointAction(oversized, cfg, true, false).oversized,
    true,
  );
  assertEquals(
    evaluateCheckpointAction(oversized, cfg, true, false).runPassive,
    true,
  );
  assertEquals(shouldTruncateWal(oversized, cfg, false), false);
  assertEquals(shouldTruncateWal(oversized, cfg, true), true);

  // Backpressure escalation (>= 32,768 frames or >= 128 MiB) runs PASSIVE while active,
  // defers TRUNCATE until idleTruncateMs, and uses faster retries once idle.
  const highFrames = {
    busy: 1,
    log: DEFAULT_BACKPRESSURE_FRAMES,
    checkpointed: 1000,
    walBytes: 64 * 1024 * 1024,
  };
  assertEquals(
    evaluateCheckpointAction(highFrames, cfg, true, false).backpressure,
    true,
  );
  assertEquals(shouldTruncateWal(highFrames, cfg, false), false);
  assertEquals(shouldTruncateWal(highFrames, cfg, true), true);
  assertEquals(
    nextIdleRetryDelay(highFrames, cfg, 0, false),
    DEFAULT_IDLE_TRUNCATE_MS,
  );
  assertEquals(nextIdleRetryDelay(highFrames, cfg, 1, true), 25);

  const highBytes = {
    busy: 1,
    log: 100,
    checkpointed: 50,
    walBytes: DEFAULT_BACKPRESSURE_BYTES,
  };
  assertEquals(
    evaluateCheckpointAction(highBytes, cfg, true, false).backpressure,
    true,
  );
  assertEquals(shouldTruncateWal(highBytes, cfg, false), false);
  assertEquals(shouldTruncateWal(highBytes, cfg, true), true);
  assertEquals(
    nextIdleRetryDelay(highBytes, cfg, 0, false),
    DEFAULT_IDLE_TRUNCATE_MS,
  );
  assertEquals(nextIdleRetryDelay(highBytes, cfg, 1, true), 25);
});

test("openCheckpointConnection enforces WAL mode, mmap_size=0 and journal_size_limit=64MiB", async () => {
  const root = await fixture();
  const deletePath = join(root, "delete.db");
  const plain = new DatabaseSync(deletePath);
  plain.exec("PRAGMA journal_mode=DELETE; CREATE TABLE t(x INT);");
  plain.close();
  assertThrows(
    () => openCheckpointConnection(deletePath),
    Error,
    "expected journal_mode=wal",
  );

  const walPath = join(root, "wal.db");
  const wal = new DatabaseSync(walPath);
  wal.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x INT);");
  wal.close();
  const conn = openCheckpointConnection(walPath, 2500);
  try {
    assertEquals(
      conn.prepare("PRAGMA journal_mode").get()!.journal_mode,
      "wal",
    );
    assertEquals(conn.prepare("PRAGMA mmap_size").get()!.mmap_size, 0);
    assertEquals(conn.prepare("PRAGMA busy_timeout").get()!.timeout, 2500);
    assertEquals(
      conn.prepare("PRAGMA journal_size_limit").get()!.journal_size_limit,
      DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
    );
  } finally {
    conn.close();
  }
  assertThrows(() => openCheckpointConnection(walPath, -1), TypeError);
  assertThrows(() => openCheckpointConnection(walPath, 1000, -1), TypeError);
});

test("OtkDb enables background checkpointing by default while DigestDb requires opt-in", async () => {
  const root = await fixture();
  const otk = new OtkDb(root, [], { busyms: 5000 });
  const digest = new DigestDb(root, [], { busyms: 5000 });
  const otkOptOut = new OtkDb(await fixture(), [], {
    busyms: 5000,
    backgroundCheckpoint: false,
  });
  try {
    assert(otk.checkpointer !== undefined);
    assertEquals(
      otk.connection.prepare("PRAGMA wal_autocheckpoint").get()!
        .wal_autocheckpoint,
      0,
    );
    assertEquals(digest.checkpointer, undefined);
    assert(
      Number(
        digest.connection.prepare("PRAGMA wal_autocheckpoint").get()!
          .wal_autocheckpoint,
      ) > 0,
    );
    assertEquals(otkOptOut.checkpointer, undefined);
    assert(
      Number(
        otkOptOut.connection.prepare("PRAGMA wal_autocheckpoint").get()!
          .wal_autocheckpoint,
      ) > 0,
    );
  } finally {
    await otk.close();
    await digest.close();
    await otkOptOut.close();
  }
});

test("checkpoint worker runs PASSIVE checkpointing once WAL exceeds 1000 frames", async () => {
  const root = await fixture();
  const db = new OtkDb(root, [], {
    busyms: 5000,
    checkpoint: {
      checkpointFrames: 1000,
      truncateFrames: 100_000,
      journalSizeLimitBytes: 256 * 1024 * 1024,
    },
  });
  try {
    db.connection.exec("CREATE TABLE bulk(id INTEGER PRIMARY KEY, body BLOB)");
    const insert = db.connection.prepare("INSERT INTO bulk(body) VALUES(?)");
    const payload = new Uint8Array(4000).fill(0x5a);
    // Write 1,100 pages (~1,100+ WAL frames) across committed transactions.
    for (let batch = 0; batch < 11; batch++) {
      db.transaction(() => {
        for (let i = 0; i < 100; i++) insert.run(payload);
      });
    }
    const result = await db.checkpointer!.check(false);
    assert(
      result.stats.passiveCalls >= 1,
      `expected PASSIVE checkpoint, got ${JSON.stringify(result.stats)}`,
    );
    assert(
      result.stats.framesCheckpointed >= 1000,
      `expected >= 1000 frames checkpointed, got ${result.stats.framesCheckpointed}`,
    );
    assertEquals(result.stats.truncateCalls, 0);
    assertEquals(
      db.connection.prepare("SELECT count(*) AS n FROM bulk").get()!.n,
      1100,
    );
  } finally {
    await db.close();
  }
});

test("checkpoint worker defers TRUNCATE until genuine idle and truncates on drainCheckpoints", async () => {
  const root = await fixture();
  const db = new OtkDb(root, [], {
    busyms: 5000,
    checkpoint: {
      checkpointFrames: 40,
      truncateFrames: 80,
      idleMs: 25,
      idleTruncateMs: 120,
    },
  });
  try {
    db.connection.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, body BLOB)");
    const insert = db.connection.prepare("INSERT INTO items(body) VALUES(?)");
    const payload = new Uint8Array(4000).fill(0x33);
    db.transaction(() => {
      for (let i = 0; i < 120; i++) insert.run(payload);
    });
    // Active check pokes run PASSIVE only and never run TRUNCATE.
    const checked = await db.checkpointer!.check(false);
    assert(
      checked.stats.passiveCalls >= 1,
      `expected PASSIVE call, got ${JSON.stringify(checked.stats)}`,
    );
    assertEquals(checked.stats.truncateCalls, 0);
    assert(walFileSize(root) > 0);

    // Continued check pokes faster than idleTruncateMs keep deferring TRUNCATE.
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const poked = await db.checkpointer!.check(false);
      assertEquals(poked.stats.truncateCalls, 0);
    }

    // Once pokes stop and genuine idle elapses, TRUNCATE runs automatically.
    await waitFor(() => walFileSize(root) === 0, 4000, 20);
    assertEquals(walFileSize(root), 0);
    const afterIdle = await db.checkpointer!.check(false);
    assertEquals(afterIdle.stats.truncateCalls, 1);

    // Small write below thresholds leaves WAL non-empty until drainCheckpoints().
    db.transaction(() => {
      for (let i = 0; i < 5; i++) insert.run(payload);
    });
    assert(walFileSize(root) > 0);
    const drained = await db.drainCheckpoints();
    assert(drained !== undefined);
    assert(drained.stats.truncateCalls >= 2);
    assertEquals(drained.walBytes, 0);
    assertEquals(walFileSize(root), 0);
    assertEquals(db.checkpointer!.isClosed, true);
  } finally {
    await db.close();
  }
});

test("concurrent reader pins WAL safely while writer commits succeed and idle retry truncates after release", async () => {
  const root = await fixture();
  const db = new OtkDb(root, [], {
    busyms: 5000,
    checkpoint: {
      checkpointFrames: 20,
      truncateFrames: 40,
      idleMs: 25,
      maxIdleRetries: 40,
    },
  });
  let reader: DatabaseSync | undefined;
  try {
    db.connection.exec("CREATE TABLE log(id INTEGER PRIMARY KEY, body BLOB)");
    const insert = db.connection.prepare("INSERT INTO log(body) VALUES(?)");
    const payload = new Uint8Array(4000).fill(0x7c);
    db.transaction(() => {
      insert.run(payload);
    });
    await db.checkpointer!.ready();

    // Pin an earlier read snapshot on a separate read-only connection.
    reader = new DatabaseSync(join(root, "otk.db"), { readOnly: true });
    reader.exec("BEGIN");
    assertEquals(
      reader.prepare("SELECT count(*) AS n FROM log").get()!.n,
      1,
    );

    // Writer commits must keep succeeding while reader pins the WAL.
    for (let i = 0; i < 80; i++) {
      db.transaction(() => {
        insert.run(payload);
      });
    }
    const pinned = await db.checkpointer!.check(false);
    assert(
      pinned.walBytes > 0,
      "WAL cannot truncate while an active reader holds an older snapshot",
    );
    assertEquals(
      reader.prepare("SELECT count(*) AS n FROM log").get()!.n,
      1,
    );
    assertEquals(
      db.connection.prepare("SELECT count(*) AS n FROM log").get()!.n,
      81,
    );

    // Release reader; the worker's idle retry must truncate WAL automatically without new commits.
    reader.exec("COMMIT");
    reader.close();
    reader = undefined;

    await waitFor(() => walFileSize(root) === 0, 4000, 20);
    assertEquals(walFileSize(root), 0);
  } finally {
    if (reader) {
      try {
        reader.exec("ROLLBACK");
      } catch {
        // Ignore if not in transaction.
      }
      reader.close();
    }
    await db.close();
  }
});

test("close joins active checkpoint worker cleanly without leaking ops or resources", async () => {
  const root = await fixture();
  const db = new OtkDb(root, [], { busyms: 5000 });
  db.connection.exec("CREATE TABLE quick(id INTEGER PRIMARY KEY, v TEXT)");
  const insert = db.connection.prepare("INSERT INTO quick(v) VALUES(?)");
  for (let i = 0; i < 25; i++) {
    db.transaction(() => {
      insert.run(`row-${i}`);
    });
  }
  // Closing joins drainCheckpoints() and leaves zero dangling workers/timers.
  await db.close();
  assertEquals(db.checkpointer!.isClosed, true);

  const reopened = new OtkDb(root, [], { busyms: 5000 });
  try {
    assertEquals(
      reopened.connection.prepare("SELECT count(*) AS n FROM quick").get()!.n,
      25,
    );
    // Drain when worker was never lazily spawned (no writes on reopened) is also clean.
    assertEquals(await reopened.drainCheckpoints(), undefined);
  } finally {
    await reopened.close();
  }
});

test("drainCheckpoints called immediately after first commit finishes cleanly even during worker startup", async () => {
  const root = await fixture();
  const db = new OtkDb(root, [], { busyms: 5000 });
  try {
    db.connection.exec("CREATE TABLE early(v TEXT)");
    db.transaction(() => {
      db.connection.prepare("INSERT INTO early VALUES(?)").run("ok");
    });
    const drained = await db.drainCheckpoints();
    assert(drained !== undefined);
    assertEquals(drained.walBytes, 0);
    assertEquals(await db.drainCheckpoints(), drained);
  } finally {
    await db.close();
  }
});

test("serializeCheckpointError preserves storage problem classification and sequence", () => {
  assertEquals(
    serializeCheckpointError(
      Object.assign(new Error("database or disk is full"), {
        code: "ERR_SQLITE_ERROR",
      }),
      7,
    ),
    {
      type: "error",
      sequence: 7,
      message: "database or disk is full",
      problem: "full",
    },
  );
  assertEquals(
    serializeCheckpointError({ errcode: 10, message: "ioerr" }),
    {
      type: "error",
      message: "[object Object]",
      problem: "io",
    },
  );
  assertEquals(serializeCheckpointError(new Error("boom")), {
    type: "error",
    message: "boom",
  });
});

test("restoreWalAutocheckpoint and handleCheckpointWorkerFailure restore inline checkpointing and report storage problems", async () => {
  const root = await fixture();
  const dbPath = join(root, "fallback.db");
  const raw = new DatabaseSync(dbPath);
  const availability = new StorageAvailability();
  const observed: unknown[] = [];
  let closed = false;
  const storage = availability.register(dbPath, () => {});
  try {
    raw.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
    assertEquals(
      raw.prepare("PRAGMA wal_autocheckpoint").get()!.wal_autocheckpoint,
      0,
    );

    // Generic worker crash restores wal_autocheckpoint=1000 and reports observerError without degrading storage.
    handleCheckpointWorkerFailure(
      { error: new Error("worker crashed"), fatal: true },
      {
        path: dbPath,
        db: raw,
        closed: () => closed,
        storage: () => storage,
        availability,
        observerError: (err) => observed.push(err),
      },
    );
    assertEquals(
      raw.prepare("PRAGMA wal_autocheckpoint").get()!.wal_autocheckpoint,
      FALLBACK_WAL_AUTOCHECKPOINT,
    );
    assertEquals(availability.status().degraded, false);
    assertEquals(observed.length, 1);

    // Storage problem ("full") also degrades StorageAvailability and passes StorageFailure to observerError.
    raw.exec("PRAGMA wal_autocheckpoint=0;");
    handleCheckpointWorkerFailure(
      {
        error: new Error("database or disk is full"),
        fatal: true,
        problem: "full",
      },
      {
        path: dbPath,
        db: raw,
        closed: () => closed,
        storage: () => storage,
        availability,
        observerError: (err) => observed.push(err),
      },
    );
    assertEquals(
      raw.prepare("PRAGMA wal_autocheckpoint").get()!.wal_autocheckpoint,
      FALLBACK_WAL_AUTOCHECKPOINT,
    );
    assertEquals(availability.status(), {
      degraded: true,
      problem: "full",
      gap: 1,
    });
    assert(observed[1] instanceof StorageFailure);
    assertEquals((observed[1] as StorageFailure).problem, "full");
  } finally {
    closed = true;
    raw.close();
    storage.close();
  }
  // Closed connection returns false safely without throwing.
  assertEquals(restoreWalAutocheckpoint(raw), false);
});

class StubCheckpointWorker extends EventTarget {
  onmessage: ((event: MessageEvent<CheckpointWorkerOut>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  readonly posted: CheckpointWorkerIn[] = [];
  terminated = false;

  postMessage(message: CheckpointWorkerIn): void {
    this.posted.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitMessage(data: CheckpointWorkerOut): void {
    this.onmessage?.(new MessageEvent("message", { data }));
  }

  emitError(message: string): void {
    this.onerror?.(new ErrorEvent("error", { message }));
  }

  emitUnexpectedClose(): void {
    this.dispatchEvent(new Event("close"));
  }
}

test("WalCheckpointController forwards error events, error messages and unexpected exits", async () => {
  // 1. Worker error event.
  const crashWorker = new StubCheckpointWorker();
  const crashErrors: CheckpointWorkerError[] = [];
  const crashController = new WalCheckpointController(
    "/state/unused.db",
    undefined,
    undefined,
    (failure) => crashErrors.push(failure),
    () => crashWorker as unknown as Worker,
  );
  const readyPromise = crashController.ready();
  crashWorker.emitError("worker crashed");
  await assertRejects(() => readyPromise, Error, "worker crashed");
  assertEquals(crashController.isClosed, true);
  assertEquals(crashWorker.terminated, true);
  assertEquals(crashErrors.length, 1);
  assertEquals(crashErrors[0].fatal, true);

  // 2. Worker "error" message with StorageProblem.
  const msgWorker = new StubCheckpointWorker();
  const msgErrors: CheckpointWorkerError[] = [];
  const msgController = new WalCheckpointController(
    "/state/unused.db",
    undefined,
    undefined,
    (failure) => msgErrors.push(failure),
    () => msgWorker as unknown as Worker,
  );
  const ready2 = msgController.ready();
  msgWorker.emitMessage({
    type: "ready",
    sqliteVersion: "3.51.0",
    supportsNoop: true,
    pageSize: 4096,
  });
  await ready2;
  const checkPromise = msgController.check(false);
  msgWorker.emitMessage({
    type: "error",
    sequence: 1,
    message: "database or disk is full",
    problem: "full",
  });
  await assertRejects(() => checkPromise, Error, "database or disk is full");
  assertEquals(msgController.isClosed, true);
  assertEquals(msgErrors.length, 1);
  assertEquals(msgErrors[0].problem, "full");

  // 3. Unexpected worker exit ("close" event).
  const exitWorker = new StubCheckpointWorker();
  const exitErrors: CheckpointWorkerError[] = [];
  const exitController = new WalCheckpointController(
    "/state/unused.db",
    undefined,
    undefined,
    (failure) => exitErrors.push(failure),
    () => exitWorker as unknown as Worker,
  );
  const ready3 = exitController.ready();
  exitWorker.emitUnexpectedClose();
  await assertRejects(() => ready3, Error, "exited unexpectedly");
  assertEquals(exitController.isClosed, true);
  assertEquals(exitErrors.length, 1);
});

test("WalCheckpointController joins a healthy drain without forced termination", async function testHealthyDrain() {
  const worker = new StubCheckpointWorker();
  const controller = new WalCheckpointController(
    "/state/unused.db",
    undefined,
    undefined,
    undefined,
    () => worker as unknown as Worker,
  );
  const ready = controller.ready();
  worker.emitMessage({
    type: "ready",
    sqliteVersion: "3.51.0",
    supportsNoop: true,
    pageSize: 4096,
  });
  await ready;
  const drained = controller.drain();
  const request = worker.posted.at(-1)!;
  assert(request.type === "drain");
  worker.emitMessage({
    type: "drained",
    sequence: request.sequence,
    log: 0,
    checkpointed: 0,
    walBytes: 0,
    stats: createCheckpointStats(),
  });
  await drained;
  assertEquals(controller.isClosed, true);
  assertEquals(worker.terminated, false);
});

for (const failure of ["error", "message", "exit"] as const) {
  test(`WalCheckpointController releases an in-flight drain after worker ${failure}`, async function testFailedDrain() {
    const worker = new StubCheckpointWorker();
    const controller = new WalCheckpointController(
      "/state/unused.db",
      undefined,
      undefined,
      undefined,
      () => worker as unknown as Worker,
    );
    const ready = controller.ready();
    worker.emitMessage({
      type: "ready",
      sqliteVersion: "3.51.0",
      supportsNoop: true,
      pageSize: 4096,
    });
    await ready;
    const drained = controller.drain();
    const rejected = assertRejects(() => drained, Error);
    switch (failure) {
      case "exit":
        worker.emitUnexpectedClose();
        break;
      case "error":
        worker.emitError("worker crashed during drain");
        break;
      case "message":
        worker.emitMessage({ type: "error", message: "fatal drain failure" });
        break;
    }
    await rejected;
    assertEquals(controller.isClosed, true);
    assertEquals(worker.terminated, true);
  });
}

test("OtkDb restores PRAGMA wal_autocheckpoint=1000 and notifies observerError when real checkpoint worker fails", async () => {
  const root = await fixture();
  const availability = new StorageAvailability();
  const observed: unknown[] = [];
  const db = new OtkDb(root, [], {
    busyms: 5000,
    availability,
    observerError: (err) => observed.push(err),
  });
  try {
    assertEquals(
      db.connection.prepare("PRAGMA wal_autocheckpoint").get()!
        .wal_autocheckpoint,
      0,
    );
    // Switch journal_mode before lazy worker spawn so real checkpoint-worker init fails.
    db.connection.exec("PRAGMA journal_mode=DELETE");
    await assertRejects(
      () => db.checkpointer!.ready(),
      Error,
      "expected journal_mode=wal",
    );
    assertEquals(db.checkpointer!.isClosed, true);
    assertEquals(
      db.connection.prepare("PRAGMA wal_autocheckpoint").get()!
        .wal_autocheckpoint,
      FALLBACK_WAL_AUTOCHECKPOINT,
    );
    assertEquals(observed.length, 1);
  } finally {
    await db.close();
  }
});
