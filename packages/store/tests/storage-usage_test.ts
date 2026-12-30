// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { measureSqliteFiles, measureSqliteFileSizes, OtkDb } from "../mod.ts";
import { SqliteDb } from "../sqlite.ts";

Deno.test("filesystem measurement accounts for optional WAL without opening a database", () => {
  const root = Deno.makeTempDirSync({ prefix: "storage-files-" });
  const path = join(root, "not-sqlite.db");
  try {
    assertEquals(measureSqliteFileSizes(path), { state: "unavailable" });
    Deno.writeFileSync(path, new Uint8Array(31));
    assertEquals(measureSqliteFileSizes(path), {
      state: "available",
      databaseBytes: 31,
      walBytes: 0,
    });
    Deno.writeFileSync(`${path}-wal`, new Uint8Array(17));
    assertEquals(measureSqliteFileSizes(path), {
      state: "available",
      databaseBytes: 31,
      walBytes: 17,
    });
    Deno.removeSync(`${path}-wal`);
    Deno.mkdirSync(`${path}-wal`);
    assertEquals(measureSqliteFileSizes(path), { state: "unavailable" });
    assertEquals(measureSqliteFileSizes(root), { state: "unavailable" });
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("SqliteDb measures live files and reusable pages read-only, and closed owners never throw", async () => {
  const root = Deno.makeTempDirSync({ prefix: "storage-live-" });
  const db = new SqliteDb(root, "fixture.db", [], { busyms: 0 });
  const path = join(root, "fixture.db");
  try {
    db.connection.exec(`
      CREATE TABLE sample(value BLOB);
      INSERT INTO sample VALUES(randomblob(131072));
      DELETE FROM sample;
    `);
    const before =
      db.connection.prepare("SELECT total_changes() AS n").get()!.n;
    const measured = measureSqliteFiles(db.connection, path);
    assertEquals(measured, db.measure());
    assert(measured.state === "available");
    assertEquals(measured.databaseBytes, Deno.statSync(path).size);
    assertEquals(measured.walBytes, Deno.statSync(`${path}-wal`).size);
    assert(measured.reusableBytes > 0);
    const free = Number(
      db.connection.prepare("PRAGMA freelist_count").get()!.freelist_count,
    );
    const size = Number(
      db.connection.prepare("PRAGMA page_size").get()!.page_size,
    );
    assertEquals(measured.reusableBytes, free * size);
    assertEquals(
      db.connection.prepare("SELECT total_changes() AS n").get()!.n,
      before,
    );
    assertEquals(
      measureSqliteFiles(db.connection, join(root, "private-missing.db")),
      {
        state: "unavailable",
      },
    );
    await db.close();
    assertEquals(db.measure(), { state: "unavailable" });
    assertEquals(measureSqliteFiles(db.connection, path), {
      state: "unavailable",
    });
  } finally {
    await db.close();
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("OtkDb inherits measurement and missing files reveal no paths", async () => {
  const root = Deno.makeTempDirSync({ prefix: "storage-owner-" });
  const db = new OtkDb(root, [], { busyms: 0, backgroundCheckpoint: false });
  try {
    assertEquals(db.measure().state, "available");
    Deno.removeSync(join(root, "otk.db"));
    assertEquals(db.measure(), { state: "unavailable" });
  } finally {
    await db.close();
    Deno.removeSync(root, { recursive: true });
  }
});
