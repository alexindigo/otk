// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { SessionID, Storage } from "@otk/contract";
import { DatabaseSync } from "node:sqlite";
import { deliverySchema } from "../delivery.ts";
import { deliveryCoversTerminal } from "../metadata.ts";
import { OpencodeV2DigestSink, type V2DigestReadiness } from "../digest.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import { DeliveryObservations } from "../delivery-observations.ts";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { openReaderStorage } from "../../../core/digest/reader-storage.ts";

Deno.test("deliveryCoversTerminal matches exact parent, receipt, terminal and runID", () => {
  const receipt = {
    parentID: "opcv2-ses_parent",
    receipt: "msg_report",
    terminal: 200,
    runID: "run_1",
  };
  assertEquals(
    deliveryCoversTerminal(
      "opcv2-ses_parent",
      { terminal: 200, runID: "run_1" },
      receipt,
    ),
    true,
  );
  assertEquals(
    deliveryCoversTerminal(
      "opcv2-ses_parent",
      { terminal: 300, runID: "run_2" },
      receipt,
    ),
    false,
  );
  assertEquals(
    deliveryCoversTerminal(
      "opcv2-ses_parent",
      { terminal: 200 },
      { parentID: "opcv2-ses_parent", receipt: "msg_report", terminal: 200 },
    ),
    true,
  );
});

Deno.test("deliverySchema caches PRAGMA table_info once per DB connection", () => {
  let pragmas = 0;
  const fakeDb = {
    prepare(sql: string) {
      if (sql.startsWith("PRAGMA table_info")) pragmas++;
      return {
        all() {
          if (sql.includes("session_part")) return [{ name: "session_id" }];
          return [
            { name: "created" },
            { name: "aggregate_id" },
            { name: "type" },
            { name: "data" },
            { name: "seq" },
          ];
        },
      };
    },
  } as unknown as Parameters<typeof deliverySchema>[0];
  assertEquals(deliverySchema(fakeDb), { split: true, receiptBound: true });
  assertEquals(deliverySchema(fakeDb), { split: true, receiptBound: true });
  assertEquals(pragmas, 2, "PRAGMA table_info must run once per DB connection");
});

test("V2 A10 reader interleaves live DeliveryObservations before initial terminal scan finishes", async () => {
  const root = await tempDir("v2-live-delivery-scan-");
  const nativeFile = root + "/native.db";
  const native = new DatabaseSync(nativeFile);
  native.exec(`
    CREATE TABLE project(id TEXT,worktree TEXT);
    INSERT INTO project VALUES('p','/repo');
    CREATE TABLE session_v2(
      id TEXT PRIMARY KEY,
      project_id TEXT,
      directory TEXT,
      parent_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      time_idle INTEGER,
      idle_outcome TEXT,
      title TEXT
    );
    CREATE TABLE session_message(
      id TEXT PRIMARY KEY,
      session_id TEXT,
      type TEXT,
      seq INTEGER,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT
    );
    CREATE TABLE session_part(
      message_id TEXT,
      session_id TEXT,
      ordinal INTEGER,
      type TEXT,
      call_id TEXT,
      data TEXT
    );
    INSERT INTO session_v2 VALUES
      ('ses_z_parent','p','/repo',NULL,1,200,200,'succeeded','Parent'),
      ('ses_m_child','p','/repo','ses_z_parent',2,150,150,'succeeded','Child'),
      ('ses_a_other','p','/repo',NULL,3,100,100,'succeeded','Other');
    INSERT INTO session_message VALUES
      ('msg_idle','ses_m_child','idle',1,150,150,'{"outcome":"succeeded"}'),
      ('msg_receipt','ses_z_parent','synthetic',1,160,160,
        '{"metadata":{"source":"subagent","state":"completed","childID":"ses_m_child"}}');
  `);
  native.close();
  const store = new DatabaseSync(":memory:");
  for (const migration of opencodeV2DigestMigrations.migrations) {
    store.exec(await Deno.readTextFile(migration.sql));
  }
  const records = openReaderStorage(root);
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/project") {
        return Response.json([{ id: "p", canonical: "/repo" }]);
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = root + "/service.json";
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const signal = new AbortController().signal;
  const sink = new OpencodeV2DigestSink(
    {
      serviceFile,
      db: nativeFile,
      requestms: 5000,
      attachments: cfg().attachments,
    },
    cfg().digest,
    {
      sql: store,
      transaction: (run) => run(),
      read: () => undefined,
      turn: () => undefined,
      known: () => [],
      write() {},
      publish() {},
      diagnostic() {},
    },
    { records: records.storage },
  );
  try {
    // Queue a live delivery observation before the multi-page terminal scan completes.
    const observations = new DeliveryObservations(() => records.storage);
    await observations.remember({
      parentID: "opcv2-ses_z_parent" as import("@otk/contract").SessionID,
      refresh: true,
    }, signal);
    // Page 1 (limit=1) returns ses_z_parent (DESC parent-first).
    const step1 = await sink.readerInitialScan(1, signal, () => {});
    assertEquals(step1.report?.sessions?.map((s) => s.id), [
      "opcv2-ses_z_parent",
    ]);
    // Step 2 interleaves live delivery observation BEFORE reading ses_m_child / ses_a_other!
    const step2 = await sink.readerInitialScan(1, signal, () => {});
    const deliveredChild = step2.report?.sessions?.find((s) =>
      s.id === "opcv2-ses_m_child"
    );
    assertEquals(deliveredChild?.activity?.delivered?.receipt, "msg_receipt");
    assertEquals(step2.done, false);
  } finally {
    sink.close();
    await records.close();
    store.close();
    await server.shutdown();
  }
});

async function supervisionFixture(options: {
  seedSql?: string;
  readiness?: Partial<V2DigestReadiness>;
  wrapStorage?: (storage: Storage) => Storage;
  wrapTransaction?: (
    run: <T>(fn: () => T) => T,
  ) => <T>(fn: () => T) => T;
  onProjectList?: () => void;
} = {}) {
  const root = await tempDir("v2-delivery-sup-");
  const nativeFile = root + "/native.db";
  const native = new DatabaseSync(nativeFile);
  native.exec(`
    CREATE TABLE project(id TEXT, worktree TEXT);
    INSERT INTO project VALUES('p', '/repo');
    CREATE TABLE session_v2(
      id TEXT PRIMARY KEY,
      project_id TEXT,
      directory TEXT,
      parent_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      time_idle INTEGER,
      idle_outcome TEXT,
      title TEXT
    );
    CREATE TABLE session_message(
      id TEXT PRIMARY KEY,
      session_id TEXT,
      type TEXT,
      seq INTEGER,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT
    );
    CREATE UNIQUE INDEX session_message_seq ON session_message(session_id, seq);
    CREATE TABLE session_part(
      message_id TEXT,
      session_id TEXT,
      ordinal INTEGER,
      type TEXT,
      call_id TEXT,
      data TEXT
    );
    CREATE TABLE event(
      id TEXT PRIMARY KEY,
      aggregate_id TEXT,
      seq INTEGER,
      type TEXT,
      created INTEGER,
      data TEXT
    );
    ${options.seedSql ?? ""}
  `);
  const store = new DatabaseSync(":memory:");
  for (const migration of opencodeV2DigestMigrations.migrations) {
    store.exec(await Deno.readTextFile(migration.sql));
  }
  const records = openReaderStorage(root);
  const storage = options.wrapStorage
    ? options.wrapStorage(records.storage)
    : records.storage;
  let pid = 42;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid });
      }
      if (path === "/api/project") {
        options.onProjectList?.();
        return Response.json([{ id: "p", canonical: "/repo" }]);
      }
      return new Response(null, { status: 404 });
    },
  );
  const serviceFile = root + "/service.json";
  const writeService = (nextPid = pid) => {
    pid = nextPid;
    return Deno.writeTextFile(
      serviceFile,
      JSON.stringify({
        url: `http://127.0.0.1:${server.addr.port}`,
        version: "2.2.6",
        pid,
      }),
    );
  };
  await writeService(42);
  const baseTx = <T>(fn: () => T) => fn();
  const transaction = options.wrapTransaction
    ? options.wrapTransaction(baseTx)
    : baseTx;
  const sink = new OpencodeV2DigestSink(
    {
      serviceFile,
      db: nativeFile,
      requestms: 5000,
      attachments: cfg().attachments,
    },
    cfg().digest,
    {
      sql: store,
      transaction,
      read: () => undefined,
      turn: () => undefined,
      known: () => [],
      write() {},
      publish() {},
      diagnostic() {},
    },
    { records: storage, ...options.readiness },
  );
  return {
    root,
    native,
    store,
    storage,
    sink,
    serviceFile,
    writeService,
    observations: new DeliveryObservations(() => storage),
    async close() {
      sink.close();
      await records.close();
      native.close();
      store.close();
      await server.shutdown();
    },
  };
}

test("V2 delivery queue ingests live tail witnesses mid-scan and retires non-subagent user witnesses with zero scan", async () => {
  const f = await supervisionFixture({
    seedSql: `
      INSERT INTO session_v2 VALUES
        ('ses_pA','p','/repo',NULL,1,300,300,'succeeded','Parent A'),
        ('ses_cA','p','/repo','ses_pA',2,250,250,'succeeded','Child A'),
        ('ses_pB','p','/repo',NULL,3,300,300,'succeeded','Parent B'),
        ('ses_cB','p','/repo','ses_pB',4,250,250,'succeeded','Child B'),
        ('ses_pC','p','/repo',NULL,5,300,300,'succeeded','Parent C');
      INSERT INTO session_message VALUES
        ('idle_cA','ses_cA','idle',1,250,250,'{"outcome":"succeeded"}'),
        ('idle_cB','ses_cB','idle',1,250,250,'{"outcome":"succeeded"}'),
        ('a_1','ses_pA','assistant',1,10,10,'{}'),
        ('a_2','ses_pA','assistant',2,20,20,'{}'),
        ('a_3','ses_pA','assistant',3,30,30,'{}'),
        ('a_4','ses_pA','assistant',4,40,40,'{}'),
        ('a_5','ses_pA','synthetic',5,260,260,'{"metadata":{"source":"subagent","state":"completed","childID":"ses_cA"}}'),
        ('a_6','ses_pA','idle',6,270,270,'{}'),
        ('b_receipt','ses_pB','synthetic',1,260,260,'{"metadata":{"source":"subagent","state":"completed","childID":"ses_cB"}}'),
        ('c_user','ses_pC','user',1,260,260,'{"text":"hello"}');
    `,
  });
  const signal = new AbortController().signal;
  try {
    // Start a multi-page scan on pA (limit=2).
    await f.observations.remember({
      parentID: "opcv2-ses_pA" as SessionID,
      refresh: true,
    }, signal);
    const step1 = await f.sink.readerDeliveryScan(2, signal, () => {});
    assertEquals(step1.done, false);

    // While pA is mid-scan, live witnesses arrive for pB (subagent) and pC (plain user).
    await f.observations.remember({
      parentID: "opcv2-ses_pB" as SessionID,
      witness: { id: "b_receipt" },
    }, signal);
    await f.observations.remember({
      parentID: "opcv2-ses_pC" as SessionID,
      witness: { id: "c_user" },
    }, signal);

    // Next step immediately ingests tail witnesses and delivers cB BEFORE finishing pA!
    const step2 = await f.sink.readerDeliveryScan(2, signal, () => {});
    assertEquals(
      step2.report?.sessions?.find((s) => s.id === "opcv2-ses_cB")?.activity
        ?.delivered?.receipt,
      "b_receipt",
    );

    // Next step runs pC's non-subagent user witness and retires it immediately with zero scan.
    const step3 = await f.sink.readerDeliveryScan(2, signal, () => {});
    assertEquals(step3.report?.sessions ?? [], []);
    assertEquals(
      f.store.prepare(
        "SELECT count(*) AS n FROM opcv2_delivery_scan WHERE parent_id='opcv2-ses_pC'",
      ).get()?.n,
      0,
      "non-subagent user witness must retire without scheduling a scan",
    );

    // Drain remaining pA scan pages and verification pass.
    let deliveredA = false;
    let done = false;
    for (let i = 0; i < 15 && !done; i++) {
      const step = await f.sink.readerDeliveryScan(2, signal, () => {});
      if (
        step.report?.sessions?.some((s) =>
          s.id === "opcv2-ses_cA" && s.activity?.delivered?.receipt === "a_5"
        )
      ) deliveredA = true;
      done = step.done;
    }
    assert(deliveredA, "pA must finish delivering cA after witness preemption");
    assertEquals(done, true);
    assertEquals((await f.observations.pending(10, signal)).length, 0);
  } finally {
    await f.close();
  }
});

test("V2 delivery scan resolves foreground in-place tool, open tail assistant part, and unjoined enqueued receipt without seq=0 rewind", async () => {
  const f = await supervisionFixture({
    seedSql: `
      INSERT INTO session_v2 VALUES
        ('ses_p','p','/repo',NULL,1,100,100,'succeeded','Parent'),
        ('ses_fg','p','/repo','ses_p',2,90,90,'succeeded','FG Child'),
        ('ses_enq','p','/repo','ses_p',3,90,NULL,NULL,'Enq Child'),
        ('ses_tail','p','/repo','ses_p',4,90,90,'succeeded','Tail Child');
      INSERT INTO session_message VALUES
        ('idle_fg','ses_fg','idle',1,80,80,'{"outcome":"succeeded"}'),
        ('idle_tail','ses_tail','idle',1,80,80,'{"outcome":"succeeded"}'),
        ('m_1','ses_p','assistant',1,10,10,'{"content":[{"type":"tool","id":"call_fg","name":"subagent","time":{"created":10},"state":{"status":"running","metadata":{"sessionID":"ses_fg"}}}]}'),
        ('m_2','ses_p','idle',2,20,20,'{}'),
        ('m_3','ses_p','synthetic',4,50,50,'{"metadata":{"source":"subagent","state":"completed","childID":"ses_enq"}}'),
        ('m_4','ses_p','assistant',5,60,60,'{}');
      INSERT INTO event VALUES
        ('ev_enq','ses_p',3,'session.inbox.enqueued.1',45,'{"inboxID":"m_3"}');
    `,
  });
  const signal = new AbortController().signal;
  try {
    await f.observations.remember({
      parentID: "opcv2-ses_p" as SessionID,
      refresh: true,
    }, signal);
    let done = false;
    for (let i = 0; i < 10 && !done; i++) {
      done = (await f.sink.readerDeliveryScan(10, signal, () => {})).done;
    }
    assertEquals(done, true);
    // Open tail assistant at seq 5 holds cursor at [4, MAX_SAFE_INTEGER].
    assertEquals(
      f.store.prepare(
        "SELECT cursor FROM opcv2_delivery_scan WHERE parent_id='opcv2-ses_p'",
      ).get()?.cursor,
      `[4,${Number.MAX_SAFE_INTEGER}]`,
    );
    assertEquals(
      f.store.prepare(
        "SELECT receipt FROM opcv2_delivery WHERE parent_id='opcv2-ses_p' AND run_id IS NULL ORDER BY receipt",
      ).all().map((r) => r.receipt),
      ["m_1:call_fg", "m_3"],
    );

    // Mutate SQLite in place: complete m_1 tool, commit ses_enq idle, commit split part on open m_4, close with idle at seq 6.
    f.native.prepare("UPDATE session_message SET data=? WHERE id='m_1'").run(
      JSON.stringify({
        content: [{
          type: "tool",
          id: "call_fg",
          name: "subagent",
          time: { created: 10, completed: 90 },
          state: {
            status: "completed",
            content: [{ type: "text", text: "done" }],
            metadata: { sessionID: "ses_fg", status: "completed" },
          },
        }],
      }),
    );
    f.native.prepare(
      "UPDATE session_v2 SET time_idle=40,idle_outcome='succeeded',time_updated=120 WHERE id='ses_enq'",
    ).run();
    f.native.prepare(
      "INSERT INTO session_message VALUES('idle_enq','ses_enq','idle',1,40,40,'{\"outcome\":\"succeeded\"}')",
    ).run();
    f.native.prepare(
      "INSERT INTO session_part VALUES('m_4','ses_p',0,'tool','call_tail',?)",
    ).run(
      JSON.stringify({
        type: "tool",
        id: "call_tail",
        name: "subagent",
        time: { created: 60, completed: 95 },
        state: {
          status: "completed",
          content: [{ type: "text", text: "tail done" }],
          metadata: { sessionID: "ses_tail", status: "completed" },
        },
      }),
    );
    f.native.prepare(
      "INSERT INTO session_message VALUES('m_5','ses_p','idle',6,100,100,'{}')",
    ).run();
    f.native.prepare("UPDATE session_v2 SET time_updated=200 WHERE id='ses_p'")
      .run();

    await f.observations.remember({
      parentID: "opcv2-ses_p" as SessionID,
      refresh: true,
    }, signal);
    const delivered = new Map<string, string>();
    done = false;
    for (let i = 0; i < 15 && !done; i++) {
      const step = await f.sink.readerDeliveryScan(10, signal, () => {});
      for (const s of step.report?.sessions ?? []) {
        if (s.activity?.delivered?.receipt) {
          delivered.set(s.id, s.activity.delivered.receipt);
        }
      }
      done = step.done;
    }
    assertEquals(done, true);
    assertEquals(delivered.get("opcv2-ses_fg"), "m_1:call_fg");
    assertEquals(delivered.get("opcv2-ses_enq"), "m_3");
    assertEquals(delivered.get("opcv2-ses_tail"), "m_4:call_tail");
    assertEquals(
      f.store.prepare(
        "SELECT cursor FROM opcv2_delivery_scan WHERE parent_id='opcv2-ses_p'",
      ).get()?.cursor,
      `[6,${Number.MAX_SAFE_INTEGER}]`,
    );
  } finally {
    await f.close();
  }
});

test("readerInitialScan drains deliveryQueue and needsVerification before emitting done=true / complete", async () => {
  const f = await supervisionFixture({
    seedSql: `
      INSERT INTO session_v2 VALUES
        ('ses_p','p','/repo',NULL,1,200,200,'succeeded','Parent'),
        ('ses_c','p','/repo','ses_p',2,150,150,'succeeded','Child');
      INSERT INTO session_message VALUES
        ('idle_c','ses_c','idle',1,150,150,'{"outcome":"succeeded"}'),
        ('r_c','ses_p','synthetic',1,160,160,'{"metadata":{"source":"subagent","state":"completed","childID":"ses_c"}}');
    `,
  });
  const signal = new AbortController().signal;
  try {
    // Queue a newer t- key first so highWaterKey advances past legacy UUID space.
    await f.observations.remember({
      parentID: "opcv2-ses_p" as SessionID,
      witness: { id: "r_c" },
    }, signal);

    // Step 1 starts initial scan; step 2 drains the t- key and sets needsVerification=true.
    const step1 = await f.sink.readerInitialScan(2, signal, () => {});
    assertEquals(step1.done, false);
    const step2 = await f.sink.readerInitialScan(2, signal, () => {});
    assertEquals(step2.done, false);

    // Inject a legacy key sorting BEFORE the t- highWaterKey before terminal scan completes!
    await f.storage.put({
      key: "native.delivery.00000000-0000-4000-8000-000000000001",
      value: { parentID: "opcv2-ses_p", refresh: true },
    }, { signal });

    let completed = false;
    for (let i = 0; i < 20 && !completed; i++) {
      const step = await f.sink.readerInitialScan(2, signal, () => {});
      if (step.done) {
        assert(step.report?.complete !== undefined);
        // Legacy key MUST have been verified & retired BEFORE done=true was emitted!
        assertEquals(
          (await f.observations.pending(10, signal)).length,
          0,
          "all queued and verification-pass observations must drain before readerInitialScan completes",
        );
        completed = true;
      }
    }
    assert(completed, "readerInitialScan must eventually complete");
  } finally {
    await f.close();
  }
});

test("V2 delivery scan retries cleanly with zero orphaned keys after mid-step throws in retire, storage.transaction, and deliveryPage", async () => {
  let failRetireOnce = true;
  let txCalls = 0;
  const f = await supervisionFixture({
    seedSql: `
      INSERT INTO session_v2 VALUES
        ('ses_p','p','/repo',NULL,1,200,200,'succeeded','Parent'),
        ('ses_c','p','/repo','ses_p',2,150,150,'succeeded','Child');
      INSERT INTO session_message VALUES
        ('idle_c','ses_c','idle',1,150,150,'{"outcome":"succeeded"}'),
        ('r_c','ses_p','synthetic',1,160,160,'{"metadata":{"source":"subagent","state":"completed","childID":"ses_c"}}');
    `,
    wrapStorage: (inner) => ({
      ...inner,
      batch(input, opts) {
        if (failRetireOnce && input.writes.some((w) => w.kind === "delete")) {
          failRetireOnce = false;
          return Promise.reject(new Error("transient retire failure"));
        }
        return inner.batch(input, opts);
      },
    }),
    wrapTransaction: (inner) => <T>(fn: () => T): T => {
      txCalls++;
      if (txCalls === 1) {
        throw new Error("transient deliveryPage failure");
      }
      if (txCalls === 3) {
        throw new Error("transient revocation transaction failure");
      }
      return inner(fn);
    },
  });
  const signal = new AbortController().signal;
  try {
    await f.observations.remember({
      parentID: "opcv2-ses_p" as SessionID,
      witness: { id: "r_c" },
    }, signal);

    // 1st attempt fails inside #deliveryPage (txCalls=1).
    await assertRejects(
      () => f.sink.readerDeliveryScan(4, signal, () => {}),
      Error,
      "transient deliveryPage failure",
    );
    assertEquals((await f.observations.pending(10, signal)).length, 1);

    // 2nd attempt succeeds in #deliveryPage (txCalls=2), then fails in revocation storage.transaction (txCalls=3).
    await assertRejects(
      () => f.sink.readerDeliveryScan(4, signal, () => {}),
      Error,
      "transient revocation transaction failure",
    );
    assertEquals((await f.observations.pending(10, signal)).length, 1);

    // 3rd attempt succeeds in #deliveryPage & revocations, then fails in observations.retire().
    await assertRejects(
      () => f.sink.readerDeliveryScan(4, signal, () => {}),
      Error,
      "transient retire failure",
    );
    assertEquals((await f.observations.pending(10, signal)).length, 1);

    // 4th attempt retries cleanly, delivers child, and retires the observation with zero orphans!
    let delivered = false;
    let done = false;
    for (let i = 0; i < 10 && !done; i++) {
      const step = await f.sink.readerDeliveryScan(4, signal, () => {});
      if (
        step.report?.sessions?.some((s) =>
          s.id === "opcv2-ses_c" && s.activity?.delivered?.receipt === "r_c"
        )
      ) delivered = true;
      done = step.done;
    }
    assert(delivered, "retry after mid-step throws must deliver receipt");
    assertEquals(done, true);
    assertEquals((await f.observations.pending(10, signal)).length, 0);
  } finally {
    await f.close();
  }
});

test("all three local serviceFile reads bypass a parked background admission gate while preserving ioWait, AbortSignal, and sourceChanged", async () => {
  let parkBackground = false;
  let admittedCalls = 0;
  let ioWaitCalls = 0;
  let onProjectListAction: (() => void) | undefined;

  const f = await supervisionFixture({
    seedSql: `
      INSERT INTO session_v2 VALUES
        ('ses_p','p','/repo',NULL,1,200,200,'succeeded','Parent'),
        ('ses_c','p','/repo','ses_p',2,150,150,'succeeded','Child');
      INSERT INTO session_message VALUES
        ('idle_c','ses_c','idle',1,150,150,'{"outcome":"succeeded"}'),
        ('r_c','ses_p','synthetic',1,160,160,'{"metadata":{"source":"subagent","state":"completed","childID":"ses_c"}}');
    `,
    onProjectList: () => onProjectListAction?.(),
    readiness: {
      admission: (_signal, lane) => {
        admittedCalls++;
        if (parkBackground && lane === "background") {
          return new Promise<() => void>(() => {});
        }
        return Promise.resolve(() => {});
      },
      ioWait: <T>(p: Promise<T>) => {
        ioWaitCalls++;
        return p;
      },
    },
  });
  const signal = new AbortController().signal;
  try {
    // 1. Initial startup uses admitted HTTP discoverV2 + project.list.
    await f.observations.remember({
      parentID: "opcv2-ses_p" as SessionID,
      witness: { id: "r_c" },
    }, signal);
    const startup = await f.sink.readerDeliveryScan(4, signal, () => {});
    assertEquals(
      startup.report?.sessions?.find((s) => s.id === "opcv2-ses_c")?.activity
        ?.delivered?.receipt,
      "r_c",
    );
    assert(
      admittedCalls >= 2,
      "HTTP discoverV2 and project.list must remain admitted",
    );

    // 2. Permanently park the 1-slot "background" admission gate!
    parkBackground = true;
    const admittedBefore = admittedCalls;

    // 2a. Cached #prepare hit (identities) must bypass parked background admission and still call ioWait.
    const ioBeforeIdentities = ioWaitCalls;
    const idResult = await f.sink.identities({
      ids: ["opcv2-ses_p" as SessionID],
    }, signal);
    assertEquals(idResult.items.length, 1);
    assertEquals(admittedCalls, admittedBefore);
    assert(
      ioWaitCalls > ioBeforeIdentities,
      "cached #prepare must still invoke ioWait",
    );

    // 2b. #proveReaderSource (via readerDeliveryScan) must bypass parked admission, invoke ioWait, respect AbortSignal, and fire sourceChanged().
    await f.observations.remember({
      parentID: "opcv2-ses_p" as SessionID,
      witness: { id: "r_c" },
    }, signal);
    const ioBeforeProve = ioWaitCalls;
    await f.sink.readerDeliveryScan(4, signal, () => {});
    assertEquals(admittedCalls, admittedBefore);
    assert(
      ioWaitCalls > ioBeforeProve,
      "#proveReaderSource must still invoke ioWait",
    );

    // AbortSignal rejection on #proveReaderSource does not fire sourceChanged.
    await f.observations.remember({
      parentID: "opcv2-ses_p" as SessionID,
      witness: { id: "r_c" },
    }, signal);
    let sourceChangedCalls = 0;
    const aborted = AbortSignal.abort(new Error("caller aborted"));
    await assertRejects(
      () =>
        f.sink.readerDeliveryScan(4, aborted, () => {
          sourceChangedCalls++;
        }),
      Error,
      "caller aborted",
    );
    assertEquals(sourceChangedCalls, 0);

    // Registration change on #proveReaderSource fires sourceChanged without blocking on admission!
    await f.writeService(43);
    await assertRejects(
      () =>
        f.sink.readerDeliveryScan(4, signal, () => {
          sourceChangedCalls++;
        }),
      Error,
      "V2 reader source changed",
    );
    assertEquals(sourceChangedCalls, 1);
    assertEquals(admittedCalls, admittedBefore);

    // 2c. #checkRegistration during #prepare(refresh=true): allow HTTP calls through admission,
    // then park background admission AND mutate serviceFile inside /api/project before #checkRegistration runs!
    parkBackground = false;
    let checkRegCallsBefore = 0;
    onProjectListAction = () => {
      parkBackground = true;
      checkRegCallsBefore = admittedCalls;
      Deno.writeTextFileSync(
        f.serviceFile,
        JSON.stringify({
          url: "http://127.0.0.1:1",
          version: "2.2.6",
          pid: 99,
        }),
      );
    };
    const ioBeforeCheckReg = ioWaitCalls;
    await assertRejects(
      () => f.sink.projects(signal),
      Error,
      "V2 service registration changed during source proof",
    );
    assertEquals(
      admittedCalls,
      checkRegCallsBefore,
      "#checkRegistration must not request background admission after project.list",
    );
    assert(
      ioWaitCalls > ioBeforeCheckReg,
      "#checkRegistration must invoke ioWait",
    );
  } finally {
    await f.close();
  }
});
