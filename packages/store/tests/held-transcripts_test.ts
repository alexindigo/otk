// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  evictExcessHeldSessions,
  HeldTranscripts,
  heldTranscriptsMigrations,
  MAX_HELD_SESSIONS,
  OtkDb,
} from "../mod.ts";

Deno.test("directory rejects pre-delete generations after authoritative resurrection", async () => {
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
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("the durable window keeps the newest records and older active rows in source order", async () => {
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
      await db.close();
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
      await reopened.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("purging fences a captured held read or write across reopen", async () => {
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
      await db.close();
    }
    const db2 = open();
    try {
      const held = new HeldTranscripts(db2);
      assertEquals(held.current(key, 0), false);
      assertEquals(held.generation(key), undefined);
      held.replace(key, rows, 50, 0);
      assertEquals(held.read(key), []);
    } finally {
      await db2.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("HeldTranscripts enforces cross-session LRU cap and drains legacy untracked rows", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  const msg = (id: string) => [{
    id,
    body: JSON.stringify({ id }),
    inProgress: false,
  }];
  try {
    assertEquals(MAX_HELD_SESSIONS, 128);
    const held = new HeldTranscripts(db, undefined, 2);
    const k1 = { instanceID: "host", sessionID: "s1" };
    const k2 = { instanceID: "host", sessionID: "s2" };
    const k3 = { instanceID: "host", sessionID: "s3" };
    held.replace(k1, msg("m1"), 10);
    held.replace(k2, msg("m2"), 10);
    // Refresh k1 so k2 becomes the least recently used session.
    held.replace(k1, msg("m1b"), 10);
    held.replace(k3, msg("m3"), 10);
    assertEquals(held.read(k2), []);
    assertEquals(held.read(k1).map((r) => r.id), ["m1b"]);
    assertEquals(held.read(k3).map((r) => r.id), ["m3"]);

    // Insert a legacy untracked row directly and prove evictExcessHeldSessions drains it.
    db.connection.prepare(
      `INSERT INTO held_transcript_messages
         (instance_id, session_id, message_id, ordinal, generation, body)
       VALUES ('host', 'legacy', 'ml', 0, 0, '{}')`,
    ).run();
    assertEquals(evictExcessHeldSessions(db.connection, 2, 4), 1);
    assertEquals(held.read({ instanceID: "host", sessionID: "legacy" }), []);
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});
