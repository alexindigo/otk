// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  OpencodeV2DigestSink,
  OpencodeV2TranscriptDigestSink,
  type V2DigestStorage,
} from "../digest.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import { V2NativeDb } from "../native-db.ts";
import type { V2Client } from "../client.ts";
import { cfg } from "../../../tests/support/config.ts";

const one = "opcv2-ses_one", two = "opcv2-ses_two";

/** Stock-shaped native database: `event_sequence` advances, `event` is empty
 * unless `log` asks the fixture to append rows like a persisting server. */
async function fixture() {
  const root = await Deno.makeTempDir({ prefix: "reconcile-v2-" });
  const file = root + "/native.db";
  const db = new DatabaseSync(file), sql = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE project(id TEXT,worktree TEXT); INSERT INTO project VALUES('p','/repo'); CREATE TABLE session_v2(id TEXT PRIMARY KEY,project_id TEXT,directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER); INSERT INTO session_v2 VALUES('ses_one','p','/repo',NULL,1,1),('ses_two','p','/repo',NULL,1,1); CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT); CREATE INDEX message_order ON session_message(session_id,seq); CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,call_id TEXT,data TEXT); CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY NOT NULL,seq INTEGER NOT NULL); CREATE TABLE event(id TEXT PRIMARY KEY,aggregate_id TEXT NOT NULL,seq INTEGER NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL); CREATE UNIQUE INDEX event_aggregate_seq_idx ON event(aggregate_id,seq)",
  );
  for (const m of opencodeV2DigestMigrations.migrations) {
    sql.exec(await Deno.readTextFile(m.sql));
  }
  const ops: string[] = [];
  let native = new V2NativeDb(file, (op) => ops.push(op));
  const records = new Map<string, ReturnType<V2DigestStorage["read"]>>();
  let fail = false;
  let sessionRead: (() => void) | undefined;
  const client = {
    service: { pid: 1 },
    read: <T>(run: (api: unknown) => Promise<T>) =>
      run({
        session: {
          inbox: { list: () => Promise.resolve([]) },
          get: ({ sessionID }: { sessionID: string }) => {
            const session = {
              id: sessionID,
              projectID: "p",
              location: { directory: "/repo" },
              time: { created: 1, updated: 100, busy: 1, idle: 100 },
            };
            sessionRead?.();
            return Promise.resolve(session);
          },
        },
        message: { list: () => Promise.resolve({ data: [], cursor: {} }) },
      }),
  } as unknown as V2Client;
  const storage: V2DigestStorage = {
    sql,
    transaction: (run) => {
      sql.exec("BEGIN");
      try {
        const result = run();
        if (fail) throw new Error("injected commit failure");
        sql.exec("COMMIT");
        return result;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
    read: (key) => records.get(key),
    turn: () => undefined,
    known: () => [],
    write: (metadata, delta) => {
      records.set(metadata.id, {
        metadata,
        summary: delta.summary,
        deleted: delta.deleted,
      });
    },
    publish() {},
    diagnostic(_id, error) {
      throw error;
    },
  };
  const sink = new OpencodeV2TranscriptDigestSink(
    cfg().digest,
    storage,
    {},
    {
      prepare: () => Promise.resolve({ client, native }),
      native: () => native,
      check: (signal) => signal.throwIfAborted(),
    },
  );
  // The sink the worker holds: it owns its own scan owner over this storage.
  const owner = new OpencodeV2DigestSink(
    {
      serviceFile: root + "/service.json",
      db: file,
      requestms: 1000,
      attachments: cfg().attachments,
    },
    cfg().digest,
    storage,
  );
  const reads: (readonly string[] | "full")[] = [];
  const read = sink.transcript.sqlHeaders.bind(sink.transcript);
  sink.transcript.sqlHeaders = (...args) => {
    reads.push(args[3] ? [...args[3]].sort() : "full");
    return read(...args);
  };
  let logged = 0;
  /** Commit one native durable event of a session. */
  const event = (
    session: string,
    type?: string,
    data: Record<string, unknown> = {},
  ) => {
    const seq = Number(
      db.prepare(
        "INSERT INTO event_sequence VALUES(?,0) ON CONFLICT(aggregate_id) DO UPDATE SET seq=seq+1 RETURNING seq",
      ).get(session)!.seq,
    );
    if (type) {
      db.prepare("INSERT INTO event VALUES(?,?,?,?,?)").run(
        `evt_${++logged}`,
        session,
        seq,
        type,
        JSON.stringify(data),
      );
    }
    return seq;
  };
  const seed = (
    session: string,
    key: string,
    seq: number,
    type: string,
    data: Record<string, unknown> = {},
  ) =>
    db.prepare(
      "INSERT OR REPLACE INTO session_message VALUES(?,?,?,?,?,?)",
    ).run(
      key,
      session,
      type,
      seq,
      seq,
      JSON.stringify({
        time: { created: seq, completed: seq + 1 },
        model: { providerID: "p", id: "m" },
        ...data,
      }),
    );
  const step = (
    id: string,
    messages?: string[],
    sequence?: { from: number; through: number },
  ) =>
    sink.step(
      {
        sessionID: id,
        provider: sink.identity,
        revision: 0,
        updated: 100,
        messages,
        ...(sequence ? { sequence } : {}),
      },
      { rows: 2, until: Infinity },
      new AbortController().signal,
    );
  const scan = async (
    id: string,
    messages?: string[],
    sequence?: { from: number; through: number },
  ) => {
    for (let n = 0; await step(id, messages, sequence); n++) {
      if (n > 50) throw new Error("scan did not converge");
    }
  };
  const marks = (id: string) =>
    sql.prepare(
      "SELECT complete,targeted,head_seq,event_seq,source FROM opcv2_transcript_scan WHERE session_id=?",
    ).get(id);
  const header = (id: string, key: string) =>
    sql.prepare(
      "SELECT json_extract(scalar,'$.usage.cost') AS cost FROM opcv2_transcript_header WHERE session_id=? AND message_id=?",
    ).get(id, key);
  const reset = () => {
    reads.length = 0;
    ops.length = 0;
  };
  return {
    sink,
    owner,
    db,
    sql,
    reads,
    ops,
    event,
    seed,
    step,
    scan,
    marks,
    header,
    reset,
    failCommits: (value: boolean) => fail = value,
    /** Run once a session was read and before the reader gets it. */
    onSessionRead: (run?: () => void) => sessionRead = run,
    /** Replace the native database file: a new identity. */
    moveNative: async () => {
      native.close();
      const moved = root + "/moved.db";
      await Deno.copyFile(file, moved);
      native = new V2NativeDb(moved, (op) => ops.push(op));
    },
    close: async () => {
      owner.close();
      sink.close();
      native.close();
      db.close();
      sql.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

/** Two digested sessions, each complete at its native event sequence. */
async function digested() {
  const f = await fixture();
  for (const [session, id] of [["ses_one", one], ["ses_two", two]]) {
    f.seed(session, "u1-" + session, 1, "user");
    f.seed(session, "a2-" + session, 2, "assistant", { cost: 1 });
    f.event(session);
    f.event(session);
    await f.scan(id);
    assertEquals(f.marks(id)?.event_seq, 1);
    assertEquals(f.marks(id)?.head_seq, 2);
    assertEquals(f.marks(id)?.complete, 1);
  }
  f.reset();
  return f;
}

Deno.test("V2 reconnect without native changes reads no headers and stays current", async () => {
  const f = await digested();
  try {
    f.sink.connection(1);
    assertEquals([f.sink.pending(one), f.sink.pending(two)], [false, false]);
    // Startup reconcile and rollback invalidate without keys.
    f.sink.invalidate(one, 0);
    await f.scan(one);
    assertEquals(f.reads, []);
    assertEquals(f.ops.filter((op) => op === "headers"), []);
    assertEquals(f.marks(one)?.complete, 1);
    assertEquals(f.sink.pending(one), false);
  } finally {
    await f.close();
  }
});

Deno.test("V2 a change during a disconnect rewinds only the changed session on stock opencode", async () => {
  const f = await digested();
  try {
    f.seed("ses_two", "a2-ses_two", 2, "assistant", { cost: 5 });
    f.event("ses_two");
    f.sink.connection(1);
    assertEquals([f.sink.pending(one), f.sink.pending(two)], [false, true]);
    for (const id of [one, two]) {
      if (f.sink.pending(id)) f.sink.invalidate(id, 0);
      await f.scan(id);
    }
    assertEquals(f.reads.filter((read) => read === "full").length > 0, true);
    assertEquals(f.header(two, "a2-ses_two")?.cost, 5);
    assertEquals(f.marks(two)?.event_seq, 2);
    assertEquals(
      f.marks(one)?.event_seq,
      1,
      "the unchanged session kept its marks",
    );
    assertEquals([f.sink.pending(one), f.sink.pending(two)], [false, false]);
  } finally {
    await f.close();
  }
});

Deno.test("V2 live keyed updates certify contiguous coverage without a rewind", async () => {
  const f = await digested();
  try {
    f.seed("ses_one", "a2-ses_one", 2, "assistant", { cost: 3 });
    const edit = f.event("ses_one");
    f.sink.invalidate(one, 1, ["a2-ses_one"], { from: edit, through: edit });
    await f.scan(one, ["a2-ses_one"], { from: edit, through: edit });
    // An unkeyed insert event: the tail past the head mark brings the row.
    f.seed("ses_one", "u3-ses_one", 3, "user");
    const insert = f.event("ses_one");
    f.sink.invalidate(one, 2, [], { from: insert, through: insert });
    await f.scan(one, [], { from: insert, through: insert });
    assertEquals(f.reads.includes("full"), false);
    assertEquals(f.header(one, "a2-ses_one")?.cost, 3);
    assertEquals(f.marks(one)?.event_seq, insert);
    assertEquals(f.marks(one)?.head_seq, 3);
    assert(
      f.sql.prepare(
        "SELECT 1 FROM opcv2_transcript_header WHERE message_id='u3-ses_one'",
      ).get(),
    );
    assertEquals(f.sink.pending(one), false);
    f.sink.connection(2);
    assertEquals(
      f.sink.pending(one),
      false,
      "a connection bump is not a change",
    );
  } finally {
    await f.close();
  }
});

Deno.test("V2 event coverage given to the worker's sink reaches the scan without a rewind", async () => {
  const f = await digested();
  try {
    f.seed("ses_one", "s3-ses_one", 3, "model-switched");
    const insert = f.event("ses_one");
    f.owner.invalidate(one, 1, [], { from: insert, through: insert });
    await f.scan(one, [], { from: insert, through: insert });
    assertEquals(f.reads, [["s3-ses_one"]]);
    assertEquals(f.marks(one)?.event_seq, insert);
    assertEquals(f.sink.pending(one), false);
  } finally {
    await f.close();
  }
});

Deno.test("V2 a coverage gap holds the event mark and leaves the session pending", async () => {
  const f = await digested();
  try {
    f.event("ses_one"); // never reported: its effect is unknown to the digest
    const later = f.event("ses_one");
    f.sink.invalidate(one, 1, [], { from: later, through: later });
    await f.scan(one, [], { from: later, through: later });
    assertEquals(f.marks(one)?.event_seq, 1);
    assertEquals(f.sink.pending(one), true);
    assertEquals(f.reads.includes("full"), false);
  } finally {
    await f.close();
  }
});

Deno.test("V2 a commit after the session was read stays past the event mark", async () => {
  const f = await fixture();
  try {
    f.seed("ses_one", "u1-ses_one", 1, "user");
    const commit = () => {
      f.onSessionRead();
      f.event("ses_one");
    };
    const before = f.event("ses_one");
    f.onSessionRead(commit);
    await f.scan(one);
    assertEquals(f.marks(one)?.event_seq, before, "first scan");
    assertEquals(f.sink.pending(one), true);
    f.sink.invalidate(one, 1);
    f.onSessionRead(commit);
    await f.scan(one);
    assertEquals(f.marks(one)?.event_seq, before + 1, "reconcile");
    assertEquals(f.sink.pending(one), true);
    f.sink.invalidate(one, 2);
    await f.scan(one);
    assertEquals(f.marks(one)?.event_seq, before + 2);
    assertEquals(f.sink.pending(one), false);
  } finally {
    await f.close();
  }
});

Deno.test("V2 a rolled-back step rolls back its marks", async () => {
  const f = await digested();
  try {
    f.seed("ses_one", "a2-ses_one", 2, "assistant", { cost: 4 });
    const edit = f.event("ses_one");
    f.sink.invalidate(one, 1, ["a2-ses_one"], { from: edit, through: edit });
    f.failCommits(true);
    await assertRejects(() =>
      f.step(one, ["a2-ses_one"], { from: edit, through: edit })
    );
    assertEquals(f.marks(one)?.event_seq, 1);
    assertEquals(f.header(one, "a2-ses_one")?.cost, 1);
    f.failCommits(false);
    await f.scan(one, ["a2-ses_one"], { from: edit, through: edit });
    assertEquals(f.marks(one)?.event_seq, edit);
  } finally {
    await f.close();
  }
});

Deno.test("V2 the native event log reconciles lost keys, coalesced jobs and removals", async () => {
  const f = await digested();
  try {
    // A part-only edit while disconnected, then a restart lost the keyed job.
    f.seed("ses_one", "a2-ses_one", 2, "assistant", { cost: 7 });
    f.event("ses_one", "session.tool.success.2", {
      assistantMessageID: "a2-ses_one",
    });
    f.event("ses_one", "session.viewed.1");
    f.sink.invalidate(one, 1, ["a2-ses_one"]);
    await f.scan(one); // the job lost its keys
    assertEquals(f.reads, [["a2-ses_one"]]);
    assertEquals(f.header(one, "a2-ses_one")?.cost, 7);
    assertEquals(f.marks(one)?.event_seq, 3);
    assertEquals(f.marks(one)?.targeted, 0);
    // A committed revert removes the boundary and everything after it.
    f.db.prepare("DELETE FROM session_message WHERE id='a2-ses_one'").run();
    f.event("ses_one", "session.revert.committed.1", { to: "a2-ses_one" });
    f.sink.invalidate(one, 2); // coalesced into an untargeted job
    f.reset();
    await f.scan(one);
    assertEquals(f.reads, [["a2-ses_one"]]);
    assertEquals(f.header(one, "a2-ses_one"), undefined);
    assertEquals(f.sink.pending(one), false);
    // An unmapped event rewinds this session only.
    f.event("ses_one", "session.forked.2", {});
    f.sink.invalidate(one, 3);
    f.reset();
    await f.scan(one);
    assertEquals(f.reads.includes("full"), true);
    assertEquals(f.marks(one)?.event_seq, 5);
  } finally {
    await f.close();
  }
});

for (const keyed of [false, true]) {
  Deno.test(`V2 a rewind removes every vanished message over several steps (keyed update: ${keyed})`, async () => {
    const f = await digested();
    const count = () =>
      f.sql.prepare(
        "SELECT count(*) AS n FROM opcv2_transcript_header WHERE session_id=?",
      ).get(one)!.n;
    try {
      for (let seq = 3; seq <= 7; seq++) {
        f.seed("ses_one", `u${seq}-ses_one`, seq, "user");
        f.event("ses_one");
      }
      f.sink.invalidate(one, 1);
      await f.scan(one);
      assertEquals(count(), 7);
      // The five rows vanish with an event the digest cannot key.
      f.db.prepare(
        "DELETE FROM session_message WHERE session_id='ses_one' AND seq>2",
      ).run();
      f.event("ses_one");
      f.sink.invalidate(one, 2);
      if (keyed) {
        // Steps: two rows, the end of the scan with the first removals.
        await f.step(one);
        await f.step(one);
        assert(Number(count()) > 2, "the removal is still under way");
        f.sink.invalidate(one, 3, ["a2-ses_one"]);
        await f.scan(one, ["a2-ses_one"]);
      } else {
        await f.scan(one);
      }
      assertEquals(count(), 2);
      assertEquals(f.marks(one)?.complete, 1);
      assertEquals(f.sink.pending(one), false);
    } finally {
      await f.close();
    }
  });
}

Deno.test("V2 a new native database identity rewinds", async () => {
  const f = await digested();
  try {
    await f.moveNative();
    assertEquals(f.sink.pending(one), true);
    f.sink.invalidate(one, 0);
    await f.scan(one);
    assertEquals(f.reads.includes("full"), true);
    assertEquals(f.sink.pending(one), false);
  } finally {
    await f.close();
  }
});
