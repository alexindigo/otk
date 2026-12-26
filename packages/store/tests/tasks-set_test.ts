// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { OtkDb, Tasks, tasksMigrations } from "@otk/store";
import { test } from "../../../tests/support/resources.ts";
import { fixture } from "./support.ts";

test("task visibility upgrade retains old identifiers, anchors, order and empty rows", async () => {
  const root = await fixture();
  const legacy = new OtkDb(root, [{
    ...tasksMigrations,
    migrations: tasksMigrations.migrations.slice(0, 2),
  }], { busyms: 5000 });
  let id: string;
  let emptyID: string;
  try {
    legacy.connection.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?)").run(
      id = crypto.randomUUID(),
      "/repo",
      "Saved",
      3,
    );
    legacy.connection.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?)").run(
      emptyID = crypto.randomUUID(),
      "/repo",
      "Empty",
      5,
    );
    for (const [position, member] of ["root", "legacy-helper"].entries()) {
      legacy.connection.prepare("INSERT INTO task_sessions VALUES (?, ?, ?)")
        .run(id, member, position);
    }
  } finally {
    await legacy.close();
  }
  const db = new OtkDb(root, [tasksMigrations], { busyms: 5000 });
  try {
    const tasks = new Tasks(db);
    const saved = {
      id,
      directory: "/repo",
      name: "Saved",
      sessions: ["root", "legacy-helper"],
      order: 3,
    };
    const empty = {
      id: emptyID,
      directory: "/repo",
      name: "Empty",
      sessions: [],
      order: 5,
    };
    assertEquals(tasks.list(), [saved, empty]);
    const closed = { ...saved, closed: true as const, closeRevision: 1 };
    assertEquals(tasks.close(id), closed);
    assertEquals(tasks.close(id), closed);
    assertEquals(tasks.owner("root"), id);
    assertThrows(() => tasks.reopen(id, 0, "root"));
    const resumed = { ...saved, closeRevision: 1, reopenSession: "descendant" };
    assertEquals(tasks.reopen(id, 1, "descendant"), resumed);
    assertEquals(tasks.reopen(id, 1, "root"), resumed);
    assertEquals(tasks.list(), [resumed, empty]);
  } finally {
    await db.close();
  }
});

test("task reads use two set statements, retain empty groups and scope membership in SQL", async () => {
  const db = new OtkDb(await fixture(), [tasksMigrations], { busyms: 5000 });
  try {
    const tasks = new Tasks(db);
    const first = tasks.create("/p", "First", ["two", "one"]);
    const empty = tasks.create("/p", "Empty");
    tasks.create("/q", "Other", ["foreign"]);
    const prepare = db.connection.prepare.bind(db.connection);
    const sql: string[] = [];
    db.connection.prepare = (query) => {
      sql.push(query);
      return prepare(query);
    };
    assertEquals(tasks.list("/p"), [first, empty]);
    assertEquals(sql.length, 2);
    assertEquals(sql.every((s) => s.includes("directory")), true);
    sql.length = 0;
    assertEquals(tasks.get(first.id), first);
    assertEquals(sql.length, 2);
    sql.length = 0;
    assertEquals(tasks.getMany([empty.id, first.id, first.id]), [first, empty]);
    assertEquals(sql.length, 2);
    sql.length = 0;
    assertEquals(tasks.getMany([]), []);
    assertEquals(sql, []);
    tasks.list = () => {
      throw new Error("No population read");
    };
    assertEquals(tasks.get(first.id), first);
    assertEquals(tasks.owner("one"), first.id);
    assertEquals(tasks.owners(["one", "missing"]), { one: first.id });
  } finally {
    await db.close();
  }
});

test("task narrow grouping edits coalesce final detached records and rollback without publication", async () => {
  const db = new OtkDb(await fixture(), [tasksMigrations], { busyms: 5000 });
  try {
    const tasks = new Tasks(db);
    const first = tasks.create("/p", "First", ["a", "b"]);
    const second = tasks.create("/p", "Second", ["c"]);
    const changes: unknown[] = [];
    tasks.listen((value) => changes.push(value));
    tasks.addSession(first.id, "a");
    tasks.removeSession(first.id, "absent");
    tasks.sessions(first.id, ["a", "b"]);
    assertEquals(changes, []);
    assertThrows(() =>
      db.write((tx) => {
        tasks.removeSessions(["a", "c"], tx);
        throw new Error("rollback");
      })
    );
    assertEquals(tasks.get(first.id), first);
    assertEquals(changes, []);
    const result = db.write((tx) => {
      tasks.rename(first.id, "Renamed", tx);
      tasks.removeSessions(["a", "c"], tx);
      assertEquals(changes, []);
      return tasks.get(first.id);
    });
    assertEquals(changes, [{
      upsert: [{ ...first, name: "Renamed", sessions: ["b"] }, {
        ...second,
        sessions: [],
      }],
      remove: [],
    }]);
    result.sessions.push("not stored");
    assertEquals(tasks.get(first.id).sessions, ["b"]);
    assertThrows(() => tasks.addSession(second.id, "b"));
  } finally {
    await db.close();
  }
});
