// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { DigestDb, OtkDb } from "@otk/store";
import { test } from "../../../tests/support/resources.ts";
import { openCheckpointConnection } from "../sqlite.ts";
import {
  checkpointedFrameDelta,
  createCheckpointStats,
  DEFAULT_BACKPRESSURE_BYTES,
  DEFAULT_BACKPRESSURE_FRAMES,
  DEFAULT_CHECKPOINT_FRAMES,
  DEFAULT_IDLE_MS,
  DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
  DEFAULT_MAX_IDLE_RETRIES,
  DEFAULT_TRUNCATE_FRAMES,
  estimateWalFrames,
  evaluateCheckpointAction,
  nextIdleRetryDelay,
  parseCheckpointRow,
  resolveCheckpointConfig,
  shouldSpawnCheckpointWorker,
  shouldTruncateWal,
  supportsWalNoop,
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
  assertEquals(resolveCheckpointConfig(), {
    checkpointFrames: DEFAULT_CHECKPOINT_FRAMES,
    truncateFrames: DEFAULT_TRUNCATE_FRAMES,
    journalSizeLimitBytes: DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
    idleMs: DEFAULT_IDLE_MS,
    backpressureFrames: DEFAULT_BACKPRESSURE_FRAMES,
    backpressureBytes: DEFAULT_BACKPRESSURE_BYTES,
    maxIdleRetries: DEFAULT_MAX_IDLE_RETRIES,
  });
  assertEquals(resolveCheckpointConfig({ checkpointFrames: 250, idleMs: 50 }), {
    checkpointFrames: 250,
    truncateFrames: DEFAULT_TRUNCATE_FRAMES,
    journalSizeLimitBytes: DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
    idleMs: 50,
    backpressureFrames: DEFAULT_BACKPRESSURE_FRAMES,
    backpressureBytes: DEFAULT_BACKPRESSURE_BYTES,
    maxIdleRetries: DEFAULT_MAX_IDLE_RETRIES,
  });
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
    () => resolveCheckpointConfig({ maxIdleRetries: -1 }),
    TypeError,
  );
});

test("evaluateCheckpointAction, shouldTruncateWal and nextIdleRetryDelay implement thresholds and backpressure", () => {
  const cfg = resolveCheckpointConfig();

  // Below checkpoint threshold with NOOP support.
  const quiet = { busy: 0, log: 900, checkpointed: 200, walBytes: 4_000_000 };
  assertEquals(evaluateCheckpointAction(quiet, cfg, true, false), {
    runPassive: false,
    backpressure: false,
    oversized: false,
    uncheckpointed: 700,
  });
  assertEquals(shouldTruncateWal(quiet, cfg), false);
  assertEquals(nextIdleRetryDelay(quiet, cfg, 0), undefined);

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

  // Crossing truncateFrames requires checkpointed >= log before normal TRUNCATE.
  const pinned = {
    busy: 0,
    log: 5000,
    checkpointed: 4000,
    walBytes: 20_000_000,
  };
  assertEquals(shouldTruncateWal(pinned, cfg), false);
  assertEquals(nextIdleRetryDelay(pinned, cfg, 0), DEFAULT_IDLE_MS);
  assertEquals(
    nextIdleRetryDelay(pinned, cfg, DEFAULT_MAX_IDLE_RETRIES),
    undefined,
  );

  // Fully checkpointed above truncateFrames triggers TRUNCATE.
  const readyTruncate = {
    busy: 0,
    log: 4096,
    checkpointed: 4096,
    walBytes: 17_000_000,
  };
  assertEquals(shouldTruncateWal(readyTruncate, cfg), true);

  // Oversized WAL (>= 32 MiB) triggers PASSIVE and TRUNCATE once checkpointed.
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
  assertEquals(shouldTruncateWal(oversized, cfg), true);

  // Backpressure escalation (>= 32,768 frames or >= 128 MiB) forces immediate PASSIVE + TRUNCATE and faster retry.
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
  assertEquals(shouldTruncateWal(highFrames, cfg), true);
  assertEquals(nextIdleRetryDelay(highFrames, cfg, 0), 25);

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
  assertEquals(shouldTruncateWal(highBytes, cfg), true);
  assertEquals(nextIdleRetryDelay(highBytes, cfg, 0), 25);
});

test("openCheckpointConnection enforces WAL mode and mmap_size=0", async () => {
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
  } finally {
    conn.close();
  }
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
    await otk.closeAsync();
    digest.close();
    otkOptOut.close();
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
    await db.closeAsync();
  }
});

test("checkpoint worker truncates WAL on threshold and on drainCheckpoints", async () => {
  const root = await fixture();
  const db = new OtkDb(root, [], {
    busyms: 5000,
    checkpoint: {
      checkpointFrames: 40,
      truncateFrames: 80,
      idleMs: 25,
    },
  });
  try {
    db.connection.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, body BLOB)");
    const insert = db.connection.prepare("INSERT INTO items(body) VALUES(?)");
    const payload = new Uint8Array(4000).fill(0x33);
    db.transaction(() => {
      for (let i = 0; i < 120; i++) insert.run(payload);
    });
    const checked = await db.checkpointer!.check(false);
    assert(
      checked.stats.truncateCalls >= 1,
      `expected TRUNCATE call, got ${JSON.stringify(checked.stats)}`,
    );
    assertEquals(checked.walBytes, 0);
    assertEquals(walFileSize(root), 0);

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
    db.close();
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
    await db.closeAsync();
  }
});

test("synchronous close terminates active checkpoint worker cleanly without leaking ops or resources", async () => {
  const root = await fixture();
  const db = new OtkDb(root, [], { busyms: 5000 });
  db.connection.exec("CREATE TABLE quick(id INTEGER PRIMARY KEY, v TEXT)");
  const insert = db.connection.prepare("INSERT INTO quick(v) VALUES(?)");
  for (let i = 0; i < 25; i++) {
    db.transaction(() => {
      insert.run(`row-${i}`);
    });
  }
  // Synchronous close without awaiting drainCheckpoints() must leave zero dangling workers/timers.
  db.close();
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
    await reopened.closeAsync();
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
    db.close();
  }
});
