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
import { OpencodeV2ServerAdapter } from "../adapter.ts";
import { OpencodeV2DigestSink } from "../digest.ts";

test("V2 metadata coverage walks native update ties and changes with zero body, digest or helper work", async () => {
  const root = await tempDir("v2-metadata-");
  const file = `${root}/native.db`, serviceFile = `${root}/service.json`;
  const db = new DatabaseSync(file);
  const store = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE project(id TEXT PRIMARY KEY,worktree TEXT);
    INSERT INTO project VALUES('p','/repo');
    CREATE TABLE session_v2(id TEXT PRIMARY KEY,project_id TEXT,directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER,title TEXT,time_archived INTEGER);
    INSERT INTO session_v2 VALUES
      ('ses_a','p','/repo','ses_parent',1,30,'A',NULL),
      ('ses_b','p','/other','ses_parent',2,30,'B',40),
      ('ses_0','p','/repo',NULL,3,10,'Zero',NULL);
    CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
    INSERT INTO session_message VALUES('msg_new','ses_0','user',1,999,999,'{}');
    CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,call_id TEXT,data TEXT);
  `);
  const settings = cfg();
  const reads: [string, string][] = [], lanes: NativeReadLane[] = [];
  const scalar: unknown[] = [];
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
  let infos = 0, projects = 0, pid = 42, canonical = "/repo";
  let denyProof = false;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      switch (path) {
        case "/api/info":
          infos++;
          if (denyProof) return Response.json({}, { status: 401 });
          return Response.json({ version: "2.2.6", pid });
        case "/api/project":
          projects++;
          return Response.json([{ id: "p", canonical }]);
      }
      if (/\/message|\/part/.test(path)) counts.bodyHttp++;
      else counts.otherHttp++;
      return new Response("{}", { status: 404 });
    },
  );
  const register = () =>
    Deno.writeTextFile(
      serviceFile,
      JSON.stringify({
        url: `http://127.0.0.1:${server.addr.port}`,
        version: "2.2.6",
        pid,
      }),
    );
  const sink = new OpencodeV2DigestSink(
    {
      serviceFile,
      db: file,
      requestms: 1000,
      attachments: settings.attachments,
    },
    settings.digest,
    {
      sql: store,
      transaction: (run) => {
        counts.storageTransaction++;
        return run();
      },
      read: () => undefined,
      turn: () => undefined,
      known: () => [],
      write: () => counts.storageWrite++,
      publish: () => {
        counts.publication++;
      },
      diagnostic() {},
    },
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
    (op, sample) => {
      if (op === "session-metadata") scalar.push(sample);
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
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
  } as unknown as DigestPort;
  const adapter = new OpencodeV2ServerAdapter(
    { serviceFile, harness: settings.harness, messages: settings.messages },
    testPublication(settings.messages),
    undefined,
    undefined,
    fetch,
    provider,
  );
  const read = adapter.core.listSessionMetadata!;
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    if (/\b(?:FROM|JOIN)\s+session_(?:message|part)\b/i.test(sql)) {
      counts.bodySql++;
    }
    return prepare.call(this, sql);
  };
  try {
    await register();
    const first = await read({ limit: 1 });
    assert(first.cursor);
    assertEquals(first.coverage, "unproven");
    assertEquals(projects, 1);
    const baseline = [infos, projects];
    const second = await read({ limit: 1, cursor: first.cursor });
    assert(second.cursor);
    assertEquals(second.coverage, "unproven");
    // Still unread, but now newer than both rows behind the old time keyset.
    db.exec(
      "UPDATE session_v2 SET title='Renamed', time_updated=50 WHERE id='ses_0'",
    );
    const last = await read({ limit: 1, cursor: second.cursor });
    assertEquals([last.coverage, last.cursor], ["proven", undefined]);
    assertEquals(
      [first, second, last].flatMap((page) =>
        page.rows.map((row) => [row.id, row.timeUpdated, row.archived])
      ),
      [
        ["opcv2-ses_b", 30, true],
        ["opcv2-ses_a", 30, false],
        ["opcv2-ses_0", 50, false],
      ],
    );
    assertEquals(last.rows[0]?.title, "Renamed");
    assertEquals(scalar, [
      { limit: 2, rows: 2 },
      { limit: 2, rows: 2 },
      { limit: 2, rows: 1 },
    ]);
    assertEquals([infos, projects], baseline);
    assert(lanes.length > 0);
    assertEquals([...new Set(lanes)], ["background"]);

    const failed: SessionMetadataPage = { rows: [], coverage: "unproven" };
    assertEquals(await read({ limit: 1, cursor: "invalid" }), failed);
    assertEquals(
      await read({
        limit: 1,
        cursor: first.cursor,
        scope: { kind: "session", sessionID: "opcv2-ses_b" },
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
      ["opcv2-ses_a"],
    );
    pid++;
    await register();
    assertEquals(await read({ limit: 1, cursor: fresh.cursor }), failed);
    canonical = "/wrong_source";
    assertEquals(await read({ limit: 1 }), failed);
    assertEquals(
      reads,
      Array.from({ length: 13 }, () => ["sessions.metadata", "background"]),
    );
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
    await server.shutdown();
    db.close();
    store.close();
  }
});
