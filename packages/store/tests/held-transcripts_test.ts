// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { HeldTranscripts, heldTranscriptsMigrations, OtkDb } from "../mod.ts";

Deno.test("directory rejects pre-delete generations after authoritative resurrection", () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    const held = new HeldTranscripts(db);
    const key = { instanceID: "native", sessionID: "restored" };
    const original = held.directory.generation(key)!;
    held.purge(key);
    assertEquals(held.directory.generation(key), undefined);
    held.directory.accept(key, false);
    const revived = held.directory.generation(key)!;
    assertEquals(held.directory.current(key, original), false);
    held.replace(
      key,
      [{ id: "old", body: "{}", inProgress: false }],
      1,
      original,
    );
    assertEquals(held.read(key), []);
    held.replace(
      key,
      [{ id: "new", body: "{}", inProgress: false }],
      1,
      revived,
    );
    assertEquals(held.read(key), [{ id: "new", body: "{}" }]);
  } finally {
    db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("the durable window keeps the newest records and older active rows in source order", () => {
  const path = Deno.makeTempDirSync();
  const options = { busyms: 1000 };
  const key = { instanceID: "host", sessionID: "same-session" };
  const otherInstance = { ...key, instanceID: "container" };
  const otherSession = { ...key, sessionID: "other-session" };
  const entry = (id: string, inProgress = false) => ({
    id,
    body: JSON.stringify({ content: id }),
    inProgress,
  });
  try {
    const db = new OtkDb(path, [heldTranscriptsMigrations], options);
    try {
      const held = new HeldTranscripts(db);
      held.replace(otherInstance, [entry("container")], 2);
      held.replace(otherSession, [entry("other")], 2);
      held.replace(key, [
        entry("old"),
        entry("writing", true),
        entry("also old"),
        entry("latest 1"),
        entry("latest 2"),
      ], 2);
      assertEquals(held.read(key), [
        { id: "writing", body: entry("writing").body },
        { id: "latest 1", body: entry("latest 1").body },
        { id: "latest 2", body: entry("latest 2").body },
      ]);
    } finally {
      db.close();
    }
    const reopened = new OtkDb(path, [heldTranscriptsMigrations], options);
    try {
      const held = new HeldTranscripts(reopened);
      assertEquals(held.read(otherInstance), [{
        id: "container",
        body: entry("container").body,
      }]);
      assertEquals(held.read(otherSession), [{
        id: "other",
        body: entry("other").body,
      }]);
      assertEquals(held.read(key).map(({ id }) => id), [
        "writing",
        "latest 1",
        "latest 2",
      ]);
      held.replace(key, [
        entry("writing"),
        entry("latest 2"),
        entry("latest 1"),
      ], 2);
      assertEquals(held.read(key).map(({ id }) => id), [
        "latest 2",
        "latest 1",
      ]);
    } finally {
      reopened.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("purging fences a captured held read or write across reopen", () => {
  const path = Deno.makeTempDirSync();
  const open = () =>
    new OtkDb(path, [heldTranscriptsMigrations], { busyms: 100 });
  const key = { instanceID: "host", sessionID: "session" };
  const rows = [{ id: "message", body: "{}", inProgress: false }];
  try {
    const db = open();
    try {
      const held = new HeldTranscripts(db);
      held.replace(key, rows, 50);
      const captured = held.generation(key);
      assertEquals(captured, 0);
      held.purge(key);
      assertEquals(held.read(key), []);
    } finally {
      db.close();
    }
    const db2 = open();
    try {
      const held = new HeldTranscripts(db2);
      assertEquals(held.current(key, 0), false);
      assertEquals(held.generation(key), undefined);
      held.replace(key, rows, 50, 0);
      assertEquals(held.read(key), []);
    } finally {
      db2.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});
