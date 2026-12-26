// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  bumpTaskVersion,
  OtkDb,
  readTaskVersions,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { test } from "../../../tests/support/resources.ts";
import { fixture } from "./support.ts";

test("bumpTaskVersion and every mutating Tasks method advance per-directory versions monotonically across DB reopen", async () => {
  const root = await fixture();
  let db = new OtkDb(root, [tasksMigrations], { busyms: 5000 });
  let firstID = "";
  let secondID = "";
  let otherID = "";
  try {
    const tasks = new Tasks(db);
    assertEquals(tasks.taskVersion("/a"), 0);
    assertEquals(tasks.readTaskVersions(), new Map());

    const first = tasks.create("/a", "First", ["s1"]);
    firstID = first.id;
    assertEquals(tasks.taskVersion("/a"), 1);

    const second = tasks.create("/a", "Second", ["s2"]);
    secondID = second.id;
    assertEquals(tasks.taskVersion("/a"), 2);

    const other = tasks.create("/b", "Other", ["s3"]);
    otherID = other.id;
    assertEquals(tasks.taskVersion("/b"), 1);
    assertEquals(tasks.taskVersion("/a"), 2);

    // No-op rename does not bump.
    tasks.rename(first.id, "First");
    assertEquals(tasks.taskVersion("/a"), 2);
    tasks.rename(first.id, "Renamed");
    assertEquals(tasks.taskVersion("/a"), 3);

    // No-op reorder does not bump; real reorder does.
    tasks.reorder("/a", [first.id, second.id]);
    assertEquals(tasks.taskVersion("/a"), 3);
    tasks.reorder("/a", [second.id, first.id]);
    assertEquals(tasks.taskVersion("/a"), 4);

    // sessions replacement: no-op vs change.
    tasks.sessions(first.id, ["s1"]);
    assertEquals(tasks.taskVersion("/a"), 4);
    tasks.sessions(first.id, ["s1", "s4"]);
    assertEquals(tasks.taskVersion("/a"), 5);

    // addSession / removeSession: no-op vs change.
    tasks.addSession(first.id, "s4");
    assertEquals(tasks.taskVersion("/a"), 5);
    tasks.addSession(first.id, "s5");
    assertEquals(tasks.taskVersion("/a"), 6);

    tasks.removeSession(first.id, "absent");
    assertEquals(tasks.taskVersion("/a"), 6);
    tasks.removeSession(first.id, "s5");
    assertEquals(tasks.taskVersion("/a"), 7);

    // Cross-directory move in one transaction bumps BOTH source and destination.
    db.write((tx) => {
      tasks.removeSession(first.id, "s4", tx);
      tasks.addSession(other.id, "s4", tx);
    });
    assertEquals(tasks.taskVersion("/a"), 8);
    assertEquals(tasks.taskVersion("/b"), 2);

    // removeSessions across multiple directories bumps each affected directory.
    tasks.removeSessions(["s1", "s4"]);
    assertEquals(tasks.taskVersion("/a"), 9);
    assertEquals(tasks.taskVersion("/b"), 3);

    // close and reopen bump monotonically (and idempotent calls do not).
    tasks.close(first.id);
    assertEquals(tasks.taskVersion("/a"), 10);
    tasks.close(first.id);
    assertEquals(tasks.taskVersion("/a"), 10);

    tasks.reopen(first.id, 1, "s1");
    assertEquals(tasks.taskVersion("/a"), 11);
    tasks.reopen(first.id, 1, "s1");
    assertEquals(tasks.taskVersion("/a"), 11);

    // Rollback preserves taskVersion.
    assertThrows(() =>
      db.write((tx) => {
        tasks.rename(first.id, "Rolled back", tx);
        throw new Error("rollback");
      })
    );
    assertEquals(tasks.taskVersion("/a"), 11);
  } finally {
    await db.close();
  }

  // Reopen the database and confirm versions survived and continue monotonically.
  db = new OtkDb(root, [tasksMigrations], { busyms: 5000 });
  try {
    const tasks = new Tasks(db);
    assertEquals(
      readTaskVersions(db),
      new Map([["/a", 11], ["/b", 3]]),
    );
    assertEquals(tasks.taskVersion("/a"), 11);
    assertEquals(tasks.taskVersion("/b"), 3);

    // remove bumps the deleted task's directory; missing remove is a no-op.
    assertEquals(tasks.remove("missing"), undefined);
    assertEquals(tasks.taskVersion("/a"), 11);
    assertEquals(tasks.remove(firstID)?.id, firstID);
    assertEquals(tasks.taskVersion("/a"), 12);
    assertEquals(tasks.remove(secondID)?.id, secondID);
    assertEquals(tasks.taskVersion("/a"), 13);

    // Direct helper also bumps monotonically.
    assertEquals(bumpTaskVersion(db, "/b"), 4);
    assertEquals(tasks.taskVersion("/b"), 4);
    assertEquals(tasks.remove(otherID)?.id, otherID);
    assertEquals(tasks.taskVersion("/b"), 5);
  } finally {
    await db.close();
  }
});
