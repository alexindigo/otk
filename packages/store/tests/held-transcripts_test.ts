// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch, assertThrows } from "@std/assert";
import {
  drainHeldLegacyStep,
  evictOldestHeldSessions,
  HELD_LEGACY_DRAIN_SEEKS,
  HeldTranscripts,
  heldTranscriptsMigrations,
  MAX_HELD_SESSIONS,
  nextHeldMessageSession,
  OtkDb,
  readHeldLegacyDrain,
} from "../mod.ts";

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

Deno.test("HeldTranscripts enforces the cross-session LRU cap", () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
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
    // The eviction pass alone drops the oldest sessions beyond the cap.
    assertEquals(evictOldestHeldSessions(db.connection, 2), 0);
    assertEquals(evictOldestHeldSessions(db.connection, 1), 1);
    assertEquals(held.read(k1), []);
    assertEquals(held.read(k3).map((r) => r.id), ["m3"]);
  } finally {
    db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("a v5 database drains its legacy orphans in bounded steps, once", () => {
  const path = Deno.makeTempDirSync();
  const orphans = legacyOrphans(40);
  const valid = [
    { instanceID: "host", sessionID: "valid-a" },
    { instanceID: "host", sessionID: "zz-valid" },
  ];
  try {
    seedV5(path, valid, orphans);
    const db = openHeld(path);
    try {
      assertEquals(readHeldLegacyDrain(db.connection), {
        instanceID: null,
        sessionID: null,
      });
      const held = new HeldTranscripts(db);
      const writer = { instanceID: "host", sessionID: "writer" };
      let remaining = orphanPairs(db);
      assertEquals(remaining, orphans.length);
      let steps = 0;
      while (readHeldLegacyDrain(db.connection)) {
        held.replace(writer, msg(`w${steps}`), 10);
        steps++;
        const left = orphanPairs(db);
        // One step visits at most HELD_LEGACY_DRAIN_SEEKS pairs.
        assert(remaining - left <= HELD_LEGACY_DRAIN_SEEKS);
        remaining = left;
        assert(steps <= 10, "drain did not finish");
      }
      // 40 orphans + 2 valid + writer = 43 pairs: the third step runs out of
      // pairs and finishes.
      assertEquals(steps, 3);
      assertEquals(orphanPairs(db), 0);
      for (const key of valid) {
        assertEquals(held.read(key).map(({ id }) => id), ["kept"]);
      }
      assertEquals(held.read(writer).map(({ id }) => id), ["w2"]);
      // After the drain no drain or anti-join statement runs again.
      const sql = recordPrepared(db, () => {
        held.replace(writer, msg("after"), 10);
        held.replace(valid[0], msg("kept"), 10);
      });
      assertEquals(sql.filter(isDrainSql), []);
    } finally {
      db.close();
    }
    // The finished drain is durable across reopen.
    const reopened = openHeld(path);
    try {
      assertEquals(readHeldLegacyDrain(reopened.connection), undefined);
    } finally {
      reopened.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("a fresh database never gets a drain marker or runs drain SQL", () => {
  const path = Deno.makeTempDirSync();
  const empty = Deno.makeTempDirSync();
  try {
    // An upgraded v5 database without message rows needs no drain either.
    seedV5(empty, [], []);
    const upgraded = openHeld(empty);
    try {
      assertEquals(readHeldLegacyDrain(upgraded.connection), undefined);
    } finally {
      upgraded.close();
    }
    const db = openHeld(path);
    try {
      assertEquals(readHeldLegacyDrain(db.connection), undefined);
      let held: HeldTranscripts | undefined;
      const sql = recordPrepared(db, () => {
        held = new HeldTranscripts(db, undefined, 2);
        for (let i = 0; i < 4; i++) {
          held.replace({ instanceID: "host", sessionID: `s${i}` }, msg("m"), 5);
        }
      });
      // Only the construction read touches the marker.
      assertEquals(sql.filter(isDrainSql).length, 1);
      assertMatch(sql.filter(isDrainSql)[0], /^SELECT instance_id, session_id/);
      assertEquals(
        db.connection.prepare(
          "SELECT COUNT(*) AS n FROM held_transcript_sessions",
        ).get()!.n,
        2,
      );
    } finally {
      db.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
    Deno.removeSync(empty, { recursive: true });
  }
});

Deno.test("a drain step commits its cursor with its deletes and rolls back with them", () => {
  const path = Deno.makeTempDirSync();
  try {
    seedV5(
      path,
      [{ instanceID: "host", sessionID: "valid" }],
      legacyOrphans(3),
    );
    const db = openHeld(path);
    try {
      const table = db.connection;
      const start = readHeldLegacyDrain(table)!;
      assertThrows(() => drainHeldLegacyStep(table, start, 2));
      assertThrows(() =>
        db.transaction(() => {
          drainHeldLegacyStep(table, start, 2);
          throw new Error("rollback");
        })
      );
      assertEquals(readHeldLegacyDrain(table), start);
      assertEquals(orphanPairs(db), 3);
      const first = db.transaction(() => drainHeldLegacyStep(table, start, 2));
      assertEquals(first, {
        cursor: { instanceID: "host", sessionID: "legacy-01" },
        drained: 2,
      });
      assertEquals(readHeldLegacyDrain(table), first.cursor);
      const second = db.transaction(() =>
        drainHeldLegacyStep(table, first.cursor!, 2)
      );
      // legacy-02 drained, valid kept; the cursor rests on the last pair.
      assertEquals(second, {
        cursor: { instanceID: "host", sessionID: "valid" },
        drained: 1,
      });
      const last = db.transaction(() =>
        drainHeldLegacyStep(table, second.cursor!, 2)
      );
      assertEquals(last, { cursor: undefined, drained: 0 });
      assertEquals(readHeldLegacyDrain(table), undefined);
      assertEquals(orphanPairs(db), 0);
      assertEquals(
        new HeldTranscripts(db).read({ instanceID: "host", sessionID: "valid" })
          .map(({ id }) => id),
        ["kept"],
      );
    } finally {
      db.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("the drain cursor seeks the message primary key, never scans", () => {
  const path = Deno.makeTempDirSync();
  try {
    seedV5(
      path,
      [{ instanceID: "host", sessionID: "valid" }],
      legacyOrphans(3),
    );
    const db = openHeld(path);
    try {
      const table = db.connection;
      assertEquals(
        nextHeldMessageSession(table, { instanceID: null, sessionID: null }),
        { instanceID: "host", sessionID: "legacy-00" },
      );
      assertEquals(
        nextHeldMessageSession(table, {
          instanceID: "host",
          sessionID: "legacy-00",
        }),
        { instanceID: "host", sessionID: "legacy-01" },
      );
      assertEquals(
        nextHeldMessageSession(table, {
          instanceID: "host",
          sessionID: "valid",
        }),
        undefined,
      );
      const plan = (sql: string) =>
        table.prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...Array.from(sql.matchAll(/\?/g), () => "x"))
          .map((row) => String(row.detail)).join("\n");
      const first = recordPrepared(
        db,
        () =>
          nextHeldMessageSession(table, { instanceID: null, sessionID: null }),
      );
      assertEquals(first.length, 1);
      // The first seek reads one row in PK order: no sort.
      assert(!/TEMP B-TREE/.test(plan(first[0])), plan(first[0]));
      // Every statement of a resumed step, cursor seek included, is a SEARCH.
      const step = recordPrepared(
        db,
        () =>
          db.transaction(() =>
            drainHeldLegacyStep(table, { instanceID: "host", sessionID: "a" })
          ),
      );
      const statements = [...new Set(step)];
      const seek = statements.filter((sql) =>
        /\(instance_id, session_id\) >/.test(sql)
      );
      assertEquals(seek.length, 1);
      assertMatch(
        plan(seek[0]),
        /SEARCH held_transcript_messages USING PRIMARY KEY \(\(instance_id,session_id\)>\(\?,\?\)\)/,
      );
      for (const sql of statements) {
        const detail = plan(sql);
        assert(!/\bSCAN\b|TEMP B-TREE/.test(detail), `${sql}\n${detail}`);
      }
    } finally {
      db.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

function msg(id: string) {
  return [{ id, body: JSON.stringify({ id }), inProgress: false }];
}

type Pair = { instanceID: string; sessionID: string };

function legacyOrphans(count: number): Pair[] {
  return Array.from({ length: count }, (_, i) => ({
    instanceID: "host",
    sessionID: `legacy-${String(i).padStart(2, "0")}`,
  }));
}

function openHeld(path: string): OtkDb {
  return new OtkDb(path, [heldTranscriptsMigrations], { busyms: 1000 });
}

/** A database at held-transcripts v5 with tracked sessions and pre-v5
 * message rows that have no session row. */
function seedV5(path: string, tracked: Pair[], orphans: Pair[]): void {
  const v5 = {
    feature: heldTranscriptsMigrations.feature,
    migrations: heldTranscriptsMigrations.migrations.slice(0, 5),
  };
  const db = new OtkDb(path, [v5], { busyms: 1000 });
  try {
    const message = db.connection.prepare(
      `INSERT INTO held_transcript_messages
         (instance_id, session_id, message_id, ordinal, generation, body)
       VALUES (?, ?, ?, ?, 0, '{}')`,
    );
    const session = db.connection.prepare(
      `INSERT INTO held_transcript_sessions (instance_id, session_id, touched_at)
       VALUES (?, ?, 1)`,
    );
    db.transaction(() => {
      for (const pair of tracked) {
        message.run(pair.instanceID, pair.sessionID, "kept", 0);
        session.run(pair.instanceID, pair.sessionID);
      }
      for (const pair of orphans) {
        message.run(pair.instanceID, pair.sessionID, "m0", 0);
        message.run(pair.instanceID, pair.sessionID, "m1", 1);
      }
    });
  } finally {
    db.close();
  }
}

function orphanPairs(db: OtkDb): number {
  return Number(
    db.connection.prepare(
      `SELECT COUNT(*) AS n FROM (
         SELECT DISTINCT m.instance_id, m.session_id
         FROM held_transcript_messages m
         LEFT JOIN held_transcript_sessions s
           ON s.instance_id = m.instance_id AND s.session_id = m.session_id
         WHERE s.session_id IS NULL)`,
    ).get()!.n,
  );
}

function isDrainSql(sql: string): boolean {
  return /held_transcript_legacy_drain|LEFT JOIN|\(instance_id, session_id\) >|ORDER BY instance_id, session_id/
    .test(sql);
}

function recordPrepared(db: OtkDb, run: () => unknown): string[] {
  const prepare = db.connection.prepare;
  const seen: string[] = [];
  db.connection.prepare = function (sql) {
    seen.push(sql);
    return prepare.call(this, sql);
  };
  try {
    run();
  } finally {
    db.connection.prepare = prepare;
  }
  return seen;
}
