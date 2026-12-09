// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  DigestPort,
  DirtySession,
  NativeReadLane,
  ProviderReadOptions,
  SessionMetadataPage,
  SessionMetadataPageRequest,
} from "@otk/harness";
import { DatabaseSync } from "node:sqlite";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { OpencodeV1Adapter } from "../adapter.ts";
import { DigestNativeDb } from "../digest-db.ts";
import { OpencodeV1DigestSink } from "../digest.ts";

test("V1 metadata coverage walks native update ties and changes with zero body, digest or helper work", async () => {
  const root = await tempDir("v1-metadata-");
  const file = `${root}/native.db`;
  const db = new DatabaseSync(file);
  const store = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,project_id TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER);
    CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
    CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,data TEXT);
    INSERT INTO session VALUES
      ('ses_a','ses_parent','/repo','p','A',1,30,NULL),
      ('ses_b','ses_parent','/other','p','B',2,30,40),
      ('ses_0',NULL,'/repo','p','Zero',3,10,NULL);
    INSERT INTO message VALUES('msg_old','ses_0',999,'{"role":"assistant","time":{"completed":999},"finish":"stop"}');
  `);
  // Reconnection's existing delete-intent housekeeping is not pager work.
  store.exec("CREATE TABLE opcv1_delete_intents(session_id TEXT)");
  const defaults = cfg();
  const settings = { ...defaults, harness: { ...defaults.harness, db: file } };
  const calls: string[] = [], lanes: NativeReadLane[] = [];
  const reads: [string, string][] = [], scalar: unknown[] = [];
  const counts = {
    bodyHttp: 0,
    bodySql: 0,
    otherHttp: 0,
    ordinaryList: 0,
    listed: 0,
    prefetch: 0,
    digest: 0,
    helper: 0,
    storageTransaction: 0,
    storageWrite: 0,
    publication: 0,
  };
  let sampleID = "ses_b";
  let denyProof = false;
  const fetcher: typeof fetch = (input) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    if (url.pathname === "/experimental/session") {
      if (denyProof) {
        return Promise.resolve(Response.json({}, { status: 401 }));
      }
      return Promise.resolve(Response.json([{
        id: sampleID,
        directory: "/other",
        projectID: "p",
        time: { created: 2, updated: 30 },
      }]));
    }
    if (/\/message|\/part/.test(url.pathname)) counts.bodyHttp++;
    else counts.otherHttp++;
    return Promise.resolve(new Response("{}", { status: 404 }));
  };
  const sink = new OpencodeV1DigestSink(
    settings,
    settings.digest,
    {
      sql: store,
      transaction: (run) => {
        counts.storageTransaction++;
        return run();
      },
      known: () => [],
      read: () => undefined,
      turn: () => undefined,
      write: () => counts.storageWrite++,
      publish: () => {
        counts.publication++;
      },
      diagnostic() {},
    },
    fetcher,
    (file) =>
      new DigestNativeDb(file, (op, sample) => {
        scalar.push([op, sample]);
      }),
    {
      admission: (_signal, lane) => {
        lanes.push(lane);
        return Promise.resolve(() => {});
      },
      requestTranscript: () => counts.digest++,
      listed: () => {
        counts.listed++;
        return Promise.resolve();
      },
      prefetchList: () => counts.prefetch++,
    },
  );
  const provider = {
    read(
      kind: string,
      input: SessionMetadataPageRequest,
      opts: ProviderReadOptions,
    ) {
      reads.push([kind, opts.priority]);
      if (kind !== "sessions.metadata") counts.ordinaryList++;
      return sink.readers["sessions.metadata"]!(
        input,
        opts.signal ?? new AbortController().signal,
      );
    },
    observe(_connection: number, dirty: readonly DirtySession[]) {
      for (const { reason } of dirty) {
        if (reason === "helper" || reason === "helper-hint") counts.helper++;
      }
    },
    release() {},
    stop: () => Promise.resolve(),
  } as unknown as DigestPort;
  const adapter = new OpencodeV1Adapter(
    settings,
    testPublication(settings.messages),
    fetcher,
    provider,
  );
  const read = adapter.core.listSessionMetadata!;
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    if (/\b(?:FROM|JOIN)\s+(?:message|part)\b/i.test(sql)) counts.bodySql++;
    return prepare.call(this, sql);
  };
  try {
    const first = await read({ limit: 1 });
    assert(first.cursor);
    assertEquals(first.coverage, "unproven");
    const second = await read({ limit: 1, cursor: first.cursor });
    assert(second.cursor);
    assertEquals(second.coverage, "unproven");
    // Still unread, but now newer than both rows behind the old time keyset.
    db.exec(
      "UPDATE session SET title='Renamed', time_updated=50 WHERE id='ses_0'",
    );
    const last = await read({ limit: 1, cursor: second.cursor });
    assertEquals([last.coverage, last.cursor], ["proven", undefined]);
    assertEquals(
      [first, second, last].flatMap((page) =>
        page.rows.map((row) => [row.id, row.timeUpdated, row.archived])
      ),
      [
        ["opcv1-ses_b", 30, true],
        ["opcv1-ses_a", 30, false],
        ["opcv1-ses_0", 50, false],
      ],
    );
    assertEquals(last.rows[0]?.title, "Renamed");
    assertEquals(scalar, [
      ["session-metadata", { limit: 1, rows: 1 }],
      ["session-metadata", { limit: 2, rows: 2 }],
      ["session-metadata", { limit: 2, rows: 2 }],
      ["session-metadata", { limit: 2, rows: 1 }],
    ]);
    assertEquals(calls.length, 1);
    assertEquals(lanes, ["background"]);

    const failed: SessionMetadataPage = { rows: [], coverage: "unproven" };
    assertEquals(await read({ limit: 1, cursor: "invalid" }), failed);
    assertEquals(
      await read({
        limit: 1,
        cursor: first.cursor,
        scope: { kind: "directory", directory: "/repo" },
      }),
      failed,
    );
    denyProof = true;
    assertEquals(await read({ limit: 1 }), failed);
    assertEquals(await read({ limit: 1, cursor: first.cursor }), failed);
    denyProof = false;
    assertEquals(await read({ limit: 1, cursor: first.cursor }), failed);
    const fresh = await read({ limit: 1 });
    assert(fresh.cursor);
    assertEquals(await read({ limit: 1, cursor: first.cursor }), failed);
    assertEquals(
      (await read({ limit: 1, cursor: fresh.cursor })).rows.map((row) =>
        row.id
      ),
      ["opcv1-ses_a"],
    );
    sink.connection(1);
    assertEquals(await read({ limit: 1, cursor: fresh.cursor }), failed);
    sampleID = "ses_wrong_source";
    assertEquals(await read({ limit: 1 }), failed);
    assertEquals(
      reads,
      Array.from({ length: 13 }, () => ["sessions.metadata", "background"]),
    );
    assertEquals(calls, [
      "/experimental/session?limit=1&archived=true",
      "/experimental/session?limit=1&archived=true",
      "/experimental/session?limit=1&archived=true",
      "/experimental/session?limit=1&archived=true",
    ]);
    assertEquals(counts, {
      bodyHttp: 0,
      bodySql: 0,
      otherHttp: 0,
      ordinaryList: 0,
      listed: 0,
      prefetch: 0,
      digest: 0,
      helper: 0,
      storageTransaction: 0,
      storageWrite: 0,
      publication: 0,
    });
  } finally {
    DatabaseSync.prototype.prepare = prepare;
    await adapter.core.stop();
    sink.close();
    db.close();
    store.close();
  }
});
