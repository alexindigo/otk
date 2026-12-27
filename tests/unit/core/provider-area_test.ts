// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { DigestDb } from "@otk/store";
import {
  openProviderArea,
  providerAreaPath,
} from "../../../core/digest/provider-area.ts";

const migrations = {
  feature: "fixture-reader",
  migrations: [{
    version: 1,
    sql: "CREATE TABLE records (value TEXT NOT NULL)",
  }],
};

Deno.test("failed reader area open releases its file before a corrected reopen", async function testFailedOpen() {
  const path = await Deno.makeTempDir();
  try {
    await assertRejects(() =>
      openProviderArea(path, "fixture-reader", {
        ...migrations,
        migrations: [{ version: 1, sql: "invalid migration SQL" }],
      })
    );
    const db = await openProviderArea(path, "fixture-reader", migrations);
    try {
      assertEquals(db.connection.prepare("SELECT * FROM records").all(), []);
    } finally {
      await db.close();
    }
  } finally {
    await Deno.remove(path, { recursive: true });
  }
});

Deno.test("reader area preserves legacy rows once without sharing its writes", async function testReaderArea() {
  const path = await Deno.makeTempDir();
  let original: DigestDb | undefined;
  let reader: DigestDb | undefined;
  try {
    original = new DigestDb(path, [migrations], { busyms: 0 });
    original.connection.exec("INSERT INTO records VALUES ('legacy')");
    assertThrows(() => providerAreaPath(path, "../escape"), TypeError);
    reader = await openProviderArea(path, "fixture-reader", migrations);
    assertEquals(
      reader.connection.prepare("SELECT value FROM records").get()?.value,
      "legacy",
    );
    reader.connection.exec("UPDATE records SET value='private'");
    assertEquals(
      original.connection.prepare("SELECT value FROM records").get()?.value,
      "legacy",
    );
    await reader.close();
    reader = undefined;
    reader = await openProviderArea(path, "fixture-reader", migrations);
    assertEquals(
      reader.connection.prepare("SELECT value FROM records").get()?.value,
      "private",
    );
  } finally {
    await reader?.close();
    await original?.close();
    await Deno.remove(path, { recursive: true });
  }
});

Deno.test("reader area applies pending provider data migrations to imported legacy rows", async function testLegacyImportPendingMigrations() {
  const path = await Deno.makeTempDir();
  const v1 = {
    feature: "fixture-scan",
    migrations: [{
      version: 1,
      sql:
        "CREATE TABLE scan_state (session_id TEXT PRIMARY KEY, dirty INTEGER NOT NULL, complete_revision INTEGER)",
    }],
  };
  const v2 = {
    feature: "fixture-scan",
    migrations: [
      ...v1.migrations,
      {
        version: 2,
        sql:
          "CREATE TABLE scan_images (session_id TEXT NOT NULL); UPDATE scan_state SET dirty=1, complete_revision=NULL;",
      },
    ],
  };
  let original: DigestDb | undefined;
  let reader: DigestDb | undefined;
  try {
    original = new DigestDb(path, [v1], { busyms: 0 });
    original.connection.exec(
      "INSERT INTO scan_state VALUES ('s1', 0, 7)",
    );
    reader = await openProviderArea(path, "fixture-scan", v2);
    const imported = reader.connection.prepare(
      "SELECT dirty, complete_revision FROM scan_state WHERE session_id='s1'",
    ).get();
    assertEquals(
      {
        dirty: imported?.dirty,
        complete_revision: imported?.complete_revision,
      },
      { dirty: 1, complete_revision: null },
    );
    // Legacy file remains untouched (read-only).
    const legacy = original.connection.prepare(
      "SELECT dirty, complete_revision FROM scan_state WHERE session_id='s1'",
    ).get();
    assertEquals(
      { dirty: legacy?.dirty, complete_revision: legacy?.complete_revision },
      { dirty: 0, complete_revision: 7 },
    );
  } finally {
    await reader?.close();
    await original?.close();
    await Deno.remove(path, { recursive: true });
  }
});
