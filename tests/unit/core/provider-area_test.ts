// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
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

Deno.test("reader area preserves legacy rows once without sharing its writes", async function testReaderArea() {
  const path = await Deno.makeTempDir();
  let original: DigestDb | undefined;
  let reader: DigestDb | undefined;
  try {
    original = new DigestDb(path, [migrations], { busyms: 0 });
    original.connection.exec("INSERT INTO records VALUES ('legacy')");
    assertThrows(() => providerAreaPath(path, "../escape"), TypeError);
    reader = openProviderArea(path, "fixture-reader", migrations);
    assertEquals(
      reader.connection.prepare("SELECT value FROM records").get()?.value,
      "legacy",
    );
    reader.connection.exec("UPDATE records SET value='private'");
    assertEquals(
      original.connection.prepare("SELECT value FROM records").get()?.value,
      "legacy",
    );
    reader.close();
    reader = undefined;
    reader = openProviderArea(path, "fixture-reader", migrations);
    assertEquals(
      reader.connection.prepare("SELECT value FROM records").get()?.value,
      "private",
    );
  } finally {
    reader?.close();
    original?.close();
    await Deno.remove(path, { recursive: true });
  }
});
