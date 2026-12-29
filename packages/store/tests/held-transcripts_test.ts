// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  evictExcessHeldSessions,
  HeldTranscripts,
  heldTranscriptsMigrations,
  MAX_HELD_SESSIONS,
  OtkDb,
  shouldDrainLegacyHeldRows,
  trimHeldWindow,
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

Deno.test("2.407 shouldDrainLegacyHeldRows and evictExcessHeldSessions stop scanning once legacy rows are drained", async () => {
  assertEquals(shouldDrainLegacyHeldRows(2, 2, 16, false), true);
  assertEquals(shouldDrainLegacyHeldRows(1, 2, 16, false), false);
  assertEquals(shouldDrainLegacyHeldRows(2, 2, 0, false), false);
  assertEquals(shouldDrainLegacyHeldRows(2, 2, 16, true), false);

  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    const held = new HeldTranscripts(db, undefined, 2);
    const k1 = { instanceID: "host", sessionID: "s1" };
    const k2 = { instanceID: "host", sessionID: "s2" };
    held.replace(k1, [{ id: "m1", body: "{}", inProgress: false }], 10);
    held.replace(k2, [{ id: "m2", body: "{}", inProgress: false }], 10);
    for (const legacy of ["l1", "l2", "l3"]) {
      db.connection.prepare(
        `INSERT INTO held_transcript_messages
           (instance_id, session_id, message_id, ordinal, generation, body)
         VALUES ('host', ?, 'ml', 0, 0, '{}')`,
      ).run(legacy);
    }
    const state = { legacyDrained: false };
    // Full batch of 2 -> more legacy rows may remain, so stay undrained.
    assertEquals(evictExcessHeldSessions(db.connection, 2, 2, state), 2);
    assertEquals(state.legacyDrained, false);
    // Partial batch of 1 (< limit 2) -> drains final row and marks drained.
    assertEquals(evictExcessHeldSessions(db.connection, 2, 2, state), 1);
    assertEquals(state.legacyDrained, true);
    // Once marked drained, later calls skip the legacy scan completely.
    db.connection.prepare(
      `INSERT INTO held_transcript_messages
         (instance_id, session_id, message_id, ordinal, generation, body)
       VALUES ('host', 'sentinel', 'ms', 0, 0, '{}')`,
    ).run();
    assertEquals(evictExcessHeldSessions(db.connection, 2, 2, state), 0);
    assertEquals(
      held.read({ instanceID: "host", sessionID: "sentinel" }).map((r) => r.id),
      ["ms"],
    );
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("2.407 HeldTranscripts upsertMessage, trimHeldWindow, and removeMessage update rows incrementally", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
  try {
    const held = new HeldTranscripts(db, undefined, 4);
    const key = { instanceID: "host", sessionID: "inc" };
    held.upsertMessage(key, { id: "m1", body: '{"v":1}', ordinal: 0 }, 2);
    held.upsertMessage(key, { id: "m2", body: '{"v":2}', ordinal: 1 }, 2);
    assertEquals(held.readOne(key, "m1"), {
      id: "m1",
      body: '{"v":1}',
      ordinal: 0,
      generation: 0,
    });
    assertEquals(held.tail(key), {
      id: "m2",
      body: '{"v":2}',
      ordinal: 1,
      generation: 0,
    });
    // In-place update keeps ordinal and does not evict anything.
    held.upsertMessage(key, { id: "m1", body: '{"v":10}', ordinal: 0 }, 2);
    assertEquals(held.read(key), [
      { id: "m1", body: '{"v":10}' },
      { id: "m2", body: '{"v":2}' },
    ]);
    // Appending beyond limit trims oldest row unless excluded by selectEvictions.
    held.upsertMessage(
      key,
      { id: "m3", body: '{"v":3}', ordinal: 2 },
      2,
      0,
      (rows, limit) =>
        rows.slice(0, Math.max(0, rows.length - limit))
          .filter((row) => row.id !== "m1")
          .map((row) => row.id),
    );
    assertEquals(held.read(key).map((r) => r.id), ["m1", "m2", "m3"]);
    assertEquals(trimHeldWindow(db.connection, key, 2), 1);
    assertEquals(held.read(key).map((r) => r.id), ["m2", "m3"]);
    // Removing remaining rows cleans up held_transcript_sessions too.
    held.removeMessage(key, "m2");
    held.removeMessage(key, "m3");
    assertEquals(held.read(key), []);
    const tracked = db.connection.prepare(
      "SELECT COUNT(*) AS c FROM held_transcript_sessions WHERE session_id = ?",
    ).get("inc") as { c: number };
    assertEquals(tracked.c, 0);
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});
