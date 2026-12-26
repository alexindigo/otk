// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import { OtkDb, StorageAvailability } from "@otk/store";
import { resources, test } from "../../../tests/support/resources.ts";
import { fixture } from "./support.ts";

test("close releases the ready checkpoint worker file before fail-fast reopen", async function testCloseReopen() {
  const failures: string[] = [];
  for (let iteration = 0; iteration < 20; iteration++) {
    const root = await fixture();
    const db = new OtkDb(root, [], { busyms: 0 });
    try {
      await db.checkpointer!.ready();
      db.transaction(function write() {
        db.connection.exec(
          "CREATE TABLE retained(value); INSERT INTO retained VALUES(1)",
        );
      });
    } finally {
      await db.close();
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    try {
      const reopened = new OtkDb(root, [], { busyms: 0 });
      try {
        assertEquals(
          reopened.connection.prepare("SELECT value FROM retained").get()
            ?.value,
          1,
        );
      } finally {
        await reopened.close();
      }
    } catch (error) {
      failures.push(`${iteration}: ${error}`);
    }
  }
  console.info(`Fail-fast reopen failures: ${failures.length}/20`);
  assertEquals(failures, []);
});

test("concurrent close calls join one release and refuse new database work", async function testConcurrentClose() {
  let closes = 0;
  const availability = new StorageAvailability();
  const register = availability.register.bind(availability);
  availability.register = function registerConnection(path, probe) {
    const connection = register(path, probe);
    return {
      ...connection,
      close() {
        closes++;
        connection.close();
      },
    };
  };
  const db = new OtkDb(await fixture(), [], { busyms: 0, availability });
  resources().defer("database", () => db.close());
  await db.checkpointer!.ready();
  const statement = db.connection.prepare("SELECT 1");
  const closing = db.close();
  assertStrictEquals(closing, db.close());
  assertThrows(() => db.transaction(() => {}), Error, "closed");
  assertThrows(() => db.probe(), Error, "closed");
  assertThrows(() => db.connection.exec("SELECT 1"), Error, "closed");
  assertThrows(() => statement.get(), Error, "closed");
  await Promise.all([closing, db.close()]);
  assertEquals(closes, 1);
  assertEquals(db.connection.isOpen, false);
  assertStrictEquals(db.close(), closing);
});

test("close releases the database after checkpoint worker startup fails", async function testFailedWorkerClose() {
  const observed: unknown[] = [];
  const root = await fixture();
  const db = new OtkDb(root, [], {
    busyms: 0,
    observerError(error) {
      observed.push(error);
    },
  });
  resources().defer("failed database", () => db.close());
  db.connection.exec("PRAGMA journal_mode=DELETE");
  try {
    await db.checkpointer!.ready();
    throw new Error("Expected checkpoint worker startup to fail");
  } catch (error) {
    assertEquals(String(error).includes("expected journal_mode=wal"), true);
  }
  await db.close();
  assertEquals(observed.length, 1);
  assertEquals(db.connection.isOpen, false);
  const reopened = new OtkDb(root, [], { busyms: 0 });
  await reopened.close();
});
