// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import { OtkDb } from "@otk/store";
import { test } from "../../../tests/support/resources.ts";
import { fixture } from "./support.ts";

test("connection transaction commits values, rolls back errors and rejects nesting without retiring the outer transaction", async () => {
  const db = new OtkDb(await fixture(), [], { busyms: 5000 });
  try {
    db.connection.exec("CREATE TABLE sample(value TEXT)");
    const insert = db.connection.prepare("INSERT INTO sample VALUES(?)");
    assertEquals(
      db.transaction(() => {
        insert.run("saved");
        return 42;
      }),
      42,
    );
    const failure = new Error("original write failure");
    assertStrictEquals(
      assertThrows(() =>
        db.transaction(() => {
          insert.run("lost");
          throw failure;
        })
      ),
      failure,
    );
    db.transaction(() => {
      insert.run("outer");
      assertThrows(() => db.transaction(() => insert.run("inner")));
    });
    assertEquals(
      db.connection.prepare("SELECT value FROM sample").all().map((row) =>
        row.value
      ),
      ["saved", "outer"],
    );
  } finally {
    await db.close();
  }
});

test("connection transaction preserves a primary failure after an automatic rollback", async () => {
  const db = new OtkDb(await fixture(), [], { busyms: 5000 });
  try {
    const failure = new Error("write failed after native rollback");
    const error = assertThrows(() =>
      db.transaction(() => {
        db.connection.exec("ROLLBACK");
        throw failure;
      })
    );
    assertStrictEquals(error, failure);
    assertEquals(db.transaction(() => "still usable"), "still usable");
  } finally {
    await db.close();
  }
});

test("a genuine rollback failure retains both causes with the primary first", async () => {
  const db = new OtkDb(await fixture(), [], { busyms: 0 });
  const exec = db.connection.exec;
  const primary = new Error("primary"), cleanup = new Error("cleanup");
  db.connection.exec = (sql) => {
    if (sql === "ROLLBACK") throw cleanup;
    exec(sql);
  };
  try {
    const error = assertThrows(() =>
      db.transaction(() => {
        throw primary;
      }), AggregateError);
    assertStrictEquals(error.cause, primary);
    assertEquals(error.errors, [primary, cleanup]);
  } finally {
    db.connection.exec = exec;
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    await db.close();
  }
});
