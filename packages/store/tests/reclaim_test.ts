// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  createOfflineDatabase,
  DigestDb,
  openExclusiveDatabase,
  OtkDb,
  pluginStorageMigrations,
  PluginStore,
} from "@otk/store";
import { test } from "../../../tests/support/resources.ts";
import {
  RECLAIM_MAX_DELAY_MS,
  reclaimDelay,
  reclaimStep,
  resolveReclaimConfig,
  selectIncrementalVacuum,
  SpaceReclaimer,
  type SpaceReclaimerOptions,
} from "../reclaim.ts";
import { fixture } from "./support.ts";

const limits = { pages: 8, reservePages: 10 };

function pragma(db: DatabaseSync, name: string): number {
  return Number(Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]);
}

/** Rows of about one page each. */
function fill(db: OtkDb, namespace: string, count: number): void {
  const records = new PluginStore(db).scope(namespace);
  db.write(() => {
    const put = db.connection.prepare(
      "INSERT INTO plugin_storage VALUES(?,?,?)",
    );
    for (let i = 0; i < count; i++) {
      put.run(namespace, String(i).padStart(6, "0"), "x".repeat(3900));
    }
  });
  assertEquals(records.get("000000")?.length, 3900);
}

function drop(db: OtkDb, namespace: string): void {
  db.write(() =>
    db.connection.prepare("DELETE FROM plugin_storage WHERE namespace=?")
      .run(namespace)
  );
}

function open(root: string): OtkDb {
  return new OtkDb(root, [pluginStorageMigrations], {
    busyms: 0,
    backgroundCheckpoint: false,
  });
}

/** A database from before this format was selected. */
function olderDatabase(path: string): void {
  using raw = new DatabaseSync(path);
  raw.exec("PRAGMA journal_mode=WAL; CREATE TABLE older(value)");
}

test("every new store file can return freed pages, an existing one keeps its format", async () => {
  const root = await fixture(), older = await fixture();
  olderDatabase(join(older, "otk.db"));
  using cleanup = new DisposableStack();
  const main = cleanup.adopt(open(root), (db) => db.close());
  const digest = cleanup.adopt(
    new DigestDb(join(root, "digest.db"), [], { busyms: 0 }),
    (db) => db.close(),
  );
  const existing = cleanup.adopt(open(older), (db) => db.close());
  assertEquals(pragma(main.connection, "auto_vacuum"), 2);
  assertEquals(pragma(digest.connection, "auto_vacuum"), 2);
  assertEquals(pragma(existing.connection, "auto_vacuum"), 0);
  selectIncrementalVacuum(existing.connection);
  assertEquals(pragma(existing.connection, "auto_vacuum"), 0);
});

test("one step releases at most its limit and leaves a small freelist alone", async () => {
  const db = open(await fixture());
  try {
    fill(db, "live", 5);
    fill(db, "dead", 100);
    drop(db, "dead");
    const pages = pragma(db.connection, "page_count");
    assertEquals(reclaimStep(db.connection, limits), true);
    assertEquals(pragma(db.connection, "page_count"), pages - 8);
    while (reclaimStep(db.connection, limits));
    const free = pragma(db.connection, "freelist_count");
    assertEquals(free, limits.reservePages);
    assertEquals(
      new PluginStore(db).scope("live").scan({ prefix: "", limit: 9 })
        .length,
      5,
    );
    assertEquals(
      db.connection.prepare("PRAGMA integrity_check").get()?.integrity_check,
      "ok",
    );
  } finally {
    db.close();
  }
});

/** Runs scheduled steps by hand and records the delay each one asked for. */
function manualSteps() {
  const delays: number[] = [];
  let pending: (() => void) | undefined;
  return {
    delays,
    schedule(step: () => void, delayMs: number): () => void {
      assertEquals(pending, undefined, "only one step may be pending");
      delays.push(delayMs);
      pending = step;
      return () => pending = undefined;
    },
    /** Returns false when nothing is scheduled. */
    run(): boolean {
      const step = pending;
      pending = undefined;
      step?.();
      return !!step;
    },
  };
}

function reclaimer(
  db: DatabaseSync,
  overrides: Partial<SpaceReclaimerOptions> = {},
) {
  const steps = manualSteps(), errors: unknown[] = [];
  const owner = new SpaceReclaimer(db, {
    config: { pages: 8, reservePages: 8, intervalMs: 100 },
    available: () => true,
    reclaimed: () => {},
    failed: (error) => errors.push(error),
    schedule: steps.schedule,
    ...overrides,
  });
  return { owner, steps, errors };
}

/** Deleted rows of a store whose own reclaimer never gets to run. */
async function freed(): Promise<{ root: string; db: OtkDb }> {
  const root = await fixture();
  const db = new OtkDb(root, [pluginStorageMigrations], {
    busyms: 5000,
    backgroundCheckpoint: false,
    reclaim: { pages: 1_000_000, intervalMs: 60_000 },
  });
  fill(db, "live", 5);
  fill(db, "dead", 100);
  drop(db, "dead");
  return { root, db };
}

test("a deleting store shrinks its file on its own", async () => {
  for (const backgroundCheckpoint of [false, true]) {
    const root = await fixture();
    const db = new OtkDb(root, [pluginStorageMigrations], {
      busyms: 0,
      backgroundCheckpoint,
      reclaim: { pages: 8, reservePages: 8, intervalMs: 1 },
    });
    try {
      fill(db, "live", 5);
      fill(db, "dead", 1500);
      const before = pragma(db.connection, "page_count");
      drop(db, "dead");
      for (
        let turn = 0;
        turn < 4000 && pragma(db.connection, "freelist_count") > 8;
        turn++
      ) await new Promise((resolve) => setTimeout(resolve, 5));
      const pages = pragma(db.connection, "page_count");
      assert(pages <= before - 1400, `${before} -> ${pages}`);
      if (backgroundCheckpoint) await db.drainCheckpoints();
      else db.connection.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      assertEquals(
        Deno.statSync(join(root, "otk.db")).size,
        pages * pragma(db.connection, "page_size"),
      );
    } finally {
      db.close();
    }
  }
});

test("a database in the older format never reclaims", async () => {
  const root = await fixture();
  olderDatabase(join(root, "otk.db"));
  const db = new OtkDb(root, [pluginStorageMigrations], {
    busyms: 0,
    backgroundCheckpoint: false,
    reclaim: { pages: 8, reservePages: 8, intervalMs: 1 },
  });
  try {
    fill(db, "dead", 100);
    drop(db, "dead");
    const pages = pragma(db.connection, "page_count");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assertEquals(pragma(db.connection, "page_count"), pages);
  } finally {
    db.close();
  }
});

test("one commit leads to single steps until the freelist is short", async () => {
  const { db } = await freed();
  try {
    let commits = 0;
    const { owner, steps, errors } = reclaimer(db.connection, {
      reclaimed: () => commits++,
    });
    owner.notifyCommit();
    owner.notifyCommit();
    let pages = pragma(db.connection, "page_count");
    while (pragma(db.connection, "freelist_count") > 8) {
      const spare = pragma(db.connection, "freelist_count") - 8;
      assert(steps.run());
      pages -= Math.min(8, spare);
      assertEquals(pragma(db.connection, "page_count"), pages);
    }
    assert(commits > 10, `finished in ${commits} steps`);
    assertEquals(steps.run(), true);
    assertEquals(steps.run(), false);
    assertEquals(pragma(db.connection, "page_count"), pages);
    assertEquals(new Set(steps.delays), new Set([100]));
    assertEquals(errors, []);
  } finally {
    db.close();
  }
});

test("an open transaction and another writer postpone steps without an error", async () => {
  const { root, db } = await freed();
  try {
    const waits: number[] = [];
    const { owner, steps, errors } = reclaimer(
      new Proxy(db.connection, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (String(args[0]).includes("incremental_vacuum")) {
              waits.push(pragma(target, "busy_timeout"));
            }
            return Reflect.apply(value, target, args);
          };
        },
      }),
    );
    const pages = pragma(db.connection, "page_count");
    db.connection.exec("BEGIN");
    owner.notifyCommit();
    assert(steps.run());
    assertEquals(pragma(db.connection, "page_count"), pages);
    db.connection.exec("ROLLBACK");
    {
      using writer = new DatabaseSync(join(root, "otk.db"));
      writer.exec("BEGIN IMMEDIATE");
      for (let i = 0; i < 3; i++) assert(steps.run());
      writer.exec("ROLLBACK");
    }
    assertEquals(pragma(db.connection, "page_count"), pages);
    assertEquals(pragma(db.connection, "busy_timeout"), 5000);
    assert(steps.run());
    assertEquals(pragma(db.connection, "page_count"), pages - 8);
    assertEquals(steps.delays, [100, 100, 200, 400, 800, 100]);
    assertEquals(waits, [0, 0, 0, 0], "a step never waits for a lock");
    assertEquals(errors, []);
  } finally {
    db.close();
  }
});

test("a failing step is reported once until one succeeds, and close cancels", async () => {
  const { db } = await freed();
  try {
    let broken = true;
    const failure = new Error("step failed");
    const { owner, steps, errors } = reclaimer(
      new Proxy(db.connection, {
        get(target, key) {
          if (key === "exec" && broken) {
            return () => {
              throw failure;
            };
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    );
    owner.notifyCommit();
    for (let i = 0; i < 3; i++) assert(steps.run());
    assertEquals(errors, [failure]);
    broken = false;
    assert(steps.run());
    broken = true;
    assert(steps.run());
    assertEquals(errors, [failure, failure]);
    assertEquals(steps.delays, [100, 200, 400, 800, 100, 200]);
    owner.close();
    owner.notifyCommit();
    assertEquals(steps.run(), false);
  } finally {
    db.close();
  }
});

test("failed storage is left alone until its next commit", async () => {
  const { db } = await freed();
  try {
    let available = false;
    const pages = pragma(db.connection, "page_count");
    const { owner, steps } = reclaimer(db.connection, {
      available: () => available,
    });
    owner.notifyCommit();
    assert(steps.run());
    assertEquals(steps.run(), false);
    assertEquals(pragma(db.connection, "page_count"), pages);
    available = true;
    owner.notifyCommit();
    assert(steps.run());
    assertEquals(pragma(db.connection, "page_count"), pages - 8);
    owner.close();
  } finally {
    db.close();
  }
});

test("reclaim limits and delays are bounded", () => {
  assertEquals(resolveReclaimConfig({ pages: 3 }).pages, 3);
  assertThrows(() => resolveReclaimConfig({ pages: 0 }), TypeError);
  assertThrows(() => resolveReclaimConfig({ reservePages: -1 }), TypeError);
  assertThrows(() => resolveReclaimConfig({ intervalMs: 0.5 }), TypeError);
  assertEquals(reclaimDelay(100, 0), 100);
  assertEquals(reclaimDelay(100, 3), 800);
  assertEquals(reclaimDelay(100, 1000), RECLAIM_MAX_DELAY_MS);
});

test("an offline database is new, private and in the reclaimable format", async () => {
  const path = join(await fixture(), "offline.db");
  const format = { pageSize: 8192, encoding: "UTF-16le" };
  {
    using db = createOfflineDatabase(path, format);
    db.exec("CREATE TABLE t(a)");
  }
  assertEquals(Deno.statSync(path).mode! & 0o777, 0o600);
  assertThrows(
    () => createOfflineDatabase(path, format),
    Deno.errors.AlreadyExists,
  );
  using db = new DatabaseSync(path, { readOnly: true });
  assertEquals(
    ["page_size", "encoding", "auto_vacuum"].map((name) =>
      Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]
    ),
    [8192, "UTF-16le", 2],
  );
});

test("exclusive use folds the log in and excludes every other connection", async () => {
  const root = await fixture(), path = join(root, "otk.db");
  const db = open(root);
  fill(db, "live", 5);
  assertThrows(() => openExclusiveDatabase(path), Error, "locked");
  assertEquals(new PluginStore(db).scope("live").get("000004")?.length, 3900);
  db.close();
  const names = () => [...Deno.readDirSync(root)].map((entry) => entry.name);
  const alone = openExclusiveDatabase(path);
  try {
    assertEquals(names(), ["otk.db"]);
    using other = new DatabaseSync(path);
    assertThrows(
      () => other.prepare("SELECT count(*) FROM plugin_storage").get(),
      Error,
      "locked",
    );
    assertEquals(
      alone.prepare("SELECT count(*) AS n FROM plugin_storage").get()?.n,
      5,
    );
  } finally {
    alone.close();
  }
  assertEquals(names(), ["otk.db"]);
  assertThrows(() => openExclusiveDatabase(root), Error, "regular");
});
