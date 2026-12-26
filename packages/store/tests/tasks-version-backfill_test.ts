// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { OtkDb, readTaskVersions, Tasks, tasksMigrations } from "@otk/store";
import { test } from "../../../tests/support/resources.ts";
import { fixture } from "./support.ts";

test("2.323 R14: migration 005 backfills task_versions for pre-004 populated projects and readTaskVersions/taskVersion never return 0 for populated tasks", async () => {
  const root = await fixture();
  const pre004 = new OtkDb(root, [{
    ...tasksMigrations,
    migrations: tasksMigrations.migrations.slice(0, 3),
  }], { busyms: 5000 });
  try {
    pre004.connection.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?)").run(
      "t-cold-a",
      "/cold-a",
      "Cold A",
      0,
    );
    pre004.connection.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?)").run(
      "t-cold-b",
      "/cold-b",
      "Cold B",
      0,
    );
  } finally {
    await pre004.close();
  }

  const db = new OtkDb(root, [tasksMigrations], { busyms: 5000 });
  try {
    const tasks = new Tasks(db);
    assert(
      tasks.taskVersion("/cold-a") >= 1,
      "migration 005 must backfill /cold-a to version >= 1",
    );
    assert(
      tasks.taskVersion("/cold-b") >= 1,
      "migration 005 must backfill /cold-b to version >= 1",
    );
    assertEquals(tasks.taskVersion("/empty"), 0);
    const versions = readTaskVersions(db);
    assert((versions.get("/cold-a") ?? 0) >= 1);
    assert((versions.get("/cold-b") ?? 0) >= 1);
    assertEquals(versions.get("/empty"), undefined);

    // Even if a task_versions row is missing or 0 while tasks rows exist,
    // readTaskVersions() and taskVersion() must enforce the >= 1 invariant.
    db.connection.prepare("DELETE FROM task_versions WHERE directory = ?").run(
      "/cold-a",
    );
    db.connection.prepare(
      "UPDATE task_versions SET version = 0 WHERE directory = ?",
    ).run("/cold-b");
    assert(
      tasks.taskVersion("/cold-a") >= 1,
      "taskVersion() must not return 0 when tasks has rows for directory",
    );
    assert(
      tasks.taskVersion("/cold-b") >= 1,
      "taskVersion() must not return 0 when task_versions row is 0 but tasks has rows",
    );
    const repaired = readTaskVersions(db);
    assert((repaired.get("/cold-a") ?? 0) >= 1);
    assert((repaired.get("/cold-b") ?? 0) >= 1);
  } finally {
    await db.close();
  }
});
