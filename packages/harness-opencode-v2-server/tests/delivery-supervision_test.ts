// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID, Storage } from "@otk/contract";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { deliverySchema } from "../delivery.ts";
import { deliveryCoversTerminal } from "../metadata.ts";
import {
  type DeliveryWork,
  OpencodeV2DigestSink,
  selectNextDeliveryStep,
} from "../digest.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import { DeliveryObservations } from "../delivery-observations.ts";
import { cfg } from "../../../tests/support/config.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { openReaderStorage } from "../../../core/digest/reader-storage.ts";
import type { NativeReadAdmission } from "../native-readiness.ts";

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

Deno.test("selectNextDeliveryStep drains O(1) witnesses across all parents before any history scan", () => {
  assertEquals(selectNextDeliveryStep(new Map()), undefined);

  const historyOnly: DeliveryWork = {
    witnesses: new Map(),
    refresh: true,
    after: "scan",
  };
  const withWitness: DeliveryWork = {
    witnesses: new Map([
      [
        JSON.stringify(["msg_w1", undefined]),
        { witness: { id: "msg_w1" }, observations: ["obs-1"] },
      ],
    ]),
    refresh: false,
  };
  const queue = new Map<string, DeliveryWork>([
    ["opcv2-ses_a", historyOnly],
    ["opcv2-ses_b", withWitness],
  ]);

  const first = selectNextDeliveryStep(queue);
  assertEquals(first?.kind, "witness");
  assertEquals(first?.parentID, "opcv2-ses_b");
  if (first?.kind === "witness") {
    assertEquals(first.entry.witness, { id: "msg_w1" });
    assertEquals(first.entry.observations, ["obs-1"]);
  }

  withWitness.witnesses.clear();
  const second = selectNextDeliveryStep(queue);
  assertEquals(second?.kind, "history");
  assertEquals(second?.parentID, "opcv2-ses_a");
});

async function openDeliverySinkFixture(
  sqlSetup: string,
  options: {
    admission?: NativeReadAdmission;
    wrapStorage?: (storage: Storage) => Storage;
  } = {},
) {
  const root = await tempDir("v2-delivery-supervision-");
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
    CREATE TABLE session_part(
      message_id TEXT,
      session_id TEXT,
      ordinal INTEGER,
      type TEXT,
      call_id TEXT,
      data TEXT
    );
    ${sqlSetup}
  `);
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
  const storage = options.wrapStorage
    ? options.wrapStorage(records.storage)
    : records.storage;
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
    {
      records: storage,
      ...(options.admission ? { admission: options.admission } : {}),
    },
  );
  const observations = new DeliveryObservations(() => records.storage);
  return {
    native,
    store,
    records,
    observations,
    sink,
    async close() {
      sink.close();
      await records.close();
      native.close();
      store.close();
      await server.shutdown();
    },
  };
}

test("new witness for parent B is ingested, committed, emitted, and retired while parent A history scan is mid-flight", async () => {
  const f = await openDeliverySinkFixture(`
    INSERT INTO session_v2 VALUES
      ('ses_parent_a','p','/repo',NULL,1,500,500,'succeeded','Parent A'),
      ('ses_parent_b','p','/repo',NULL,2,500,500,'succeeded','Parent B'),
      ('ses_child_b','p','/repo','ses_parent_b',3,450,450,'succeeded','Child B');
    INSERT INTO session_message VALUES
      ('msg_a1','ses_parent_a','assistant',1,100,100,'{}'),
      ('msg_a2','ses_parent_a','assistant',2,200,200,'{}'),
      ('msg_a3','ses_parent_a','assistant',3,300,300,'{}'),
      ('msg_a4','ses_parent_a','assistant',4,400,400,'{}'),
      ('msg_b_idle','ses_child_b','idle',1,450,450,'{"outcome":"succeeded"}'),
      ('msg_b_receipt','ses_parent_b','synthetic',1,460,460,
        '{"metadata":{"source":"subagent","state":"completed","childID":"ses_child_b"}}');
  `);
  const signal = new AbortController().signal;
  try {
    // Queue a multi-page history scan for parent A (limit=1 takes 5+ steps).
    await f.observations.remember({
      parentID: "opcv2-ses_parent_a" as SessionID,
      refresh: true,
    }, signal);
    const step1 = await f.sink.readerDeliveryScan(1, signal, () => {});
    assertEquals(step1.done, false);
    assertEquals(
      f.store.prepare(
        "SELECT complete FROM opcv2_delivery_scan WHERE parent_id=?",
      ).get("opcv2-ses_parent_a")?.complete,
      0,
      "parent A history scan must still be mid-flight",
    );

    // While parent A's history scan is active (#deliveryWork.size > 0), write a witness for parent B.
    await f.observations.remember({
      parentID: "opcv2-ses_parent_b" as SessionID,
      witness: { id: "msg_b_receipt" },
    }, signal);

    // Next step must immediately ingest parent B's witness, emit child B, and retire parent B's observation.
    const step2 = await f.sink.readerDeliveryScan(10, signal, () => {});
    const deliveredB = step2.report?.sessions?.find((s) =>
      s.id === "opcv2-ses_child_b"
    );
    assertEquals(
      deliveredB?.activity?.delivered?.receipt,
      "msg_b_receipt",
    );
    assertEquals(
      f.store.prepare(
        "SELECT complete FROM opcv2_delivery_scan WHERE parent_id=?",
      ).get("opcv2-ses_parent_a")?.complete,
      0,
      "parent A must still be mid-flight when parent B witness lands",
    );
    const remaining = await f.observations.pending(10, signal);
    assertEquals(
      remaining.map((r) => r.observation?.parentID),
      ["opcv2-ses_parent_a" as SessionID],
      "parent B witness observation must retire immediately without waiting for parent A",
    );
  } finally {
    await f.close();
  }
});

test("non-subagent user witness retires immediately without triggering history refresh, while unmatched witness stays durable until tail refresh finishes", async () => {
  const f = await openDeliverySinkFixture(`
    INSERT INTO session_v2 VALUES
      ('ses_parent','p','/repo',NULL,1,200,200,'succeeded','Parent'),
      ('ses_child_0','p','/repo','ses_parent',2,120,120,'succeeded','Child 0'),
      ('ses_child','p','/repo','ses_parent',3,150,NULL,NULL,'Child');
    INSERT INTO session_message VALUES
      ('msg_child0_idle','ses_child_0','idle',1,120,120,'{"outcome":"succeeded"}'),
      ('msg_a1','ses_parent','assistant',1,100,100,'{}'),
      ('msg_a2','ses_parent','assistant',2,150,150,'{}'),
      ('msg_user','ses_parent','user',3,180,180,'{"content":[{"type":"text","text":"normal prompt"}]}');
  `);
  const signal = new AbortController().signal;
  try {
    // Finish initial scan so opcv2_delivery_scan is complete=1 at seq=3.
    for (let i = 0; i < 20; i++) {
      const page = await f.sink.readerInitialScan(10, signal, () => {});
      if (page.done) break;
    }
    const beforeScan = f.store.prepare(
      "SELECT cursor, complete FROM opcv2_delivery_scan WHERE parent_id=?",
    ).get("opcv2-ses_parent");
    assertEquals(beforeScan, { cursor: "[3,9007199254740991]", complete: 1 });

    // Append another normal user prompt and deliver its witness without updating opcv2_delivery_scan.
    f.native.exec(`
      INSERT INTO session_message VALUES
        ('msg_user_2','ses_parent','user',4,210,210,'{"content":[{"type":"text","text":"another prompt"}]}');
      UPDATE session_v2 SET time_updated=210 WHERE id='ses_parent';
    `);
    await f.observations.remember({
      parentID: "opcv2-ses_parent" as SessionID,
      witness: { id: "msg_user_2" },
    }, signal);

    const step1 = await f.sink.readerDeliveryScan(10, signal, () => {});
    assertEquals(step1.report?.sessions, []);
    assertEquals(
      await f.observations.pending(10, signal),
      [],
      "non-subagent user witness must retire immediately",
    );
    // Next poll sees no queued history refresh and finishes immediately; cursor did NOT move to seq=4.
    const step2 = await f.sink.readerDeliveryScan(10, signal, () => {});
    assertEquals(step2.done, true);
    assertEquals(
      f.store.prepare(
        "SELECT cursor, complete FROM opcv2_delivery_scan WHERE parent_id=?",
      ).get("opcv2-ses_parent"),
      { cursor: "[3,9007199254740991]", complete: 1 },
      "non-subagent user witness must not trigger a history refresh scan",
    );

    // An unmatched witness (message not yet committed) must stay durable and schedule a tail refresh.
    await f.observations.remember({
      parentID: "opcv2-ses_parent" as SessionID,
      witness: { id: "msg_late_receipt" },
    }, signal);
    const unmatchedStep = await f.sink.readerDeliveryScan(10, signal, () => {});
    assertEquals(unmatchedStep.done, false);
    assertEquals(
      (await f.observations.pending(10, signal)).length,
      1,
      "unmatched witness observation must remain durable until fallback tail scan completes",
    );

    // Commit the child idle + late receipt, then drain fallback tail refresh.
    f.native.exec(`
      INSERT INTO session_message VALUES
        ('msg_child_idle','ses_child','idle',1,250,250,'{"outcome":"succeeded"}'),
        ('msg_late_receipt','ses_parent','synthetic',5,260,260,
          '{"metadata":{"source":"subagent","state":"completed","childID":"ses_child"}}');
      UPDATE session_v2 SET time_idle=250, idle_outcome='succeeded', time_updated=250 WHERE id='ses_child';
      UPDATE session_v2 SET time_updated=260 WHERE id='ses_parent';
    `);
    const emitted: import("@otk/contract").SessionFact[] = [];
    for (let i = 0; i < 10; i++) {
      const page = await f.sink.readerDeliveryScan(10, signal, () => {});
      if (page.report?.sessions) emitted.push(...page.report.sessions);
      if (page.done) break;
    }
    const delivered = emitted.find((s) =>
      s.id === "opcv2-ses_child" &&
      s.activity?.delivered?.receipt === "msg_late_receipt"
    );
    assert(delivered, "fallback tail scan must discover the late receipt");
    assertEquals(await f.observations.pending(10, signal), []);
  } finally {
    await f.close();
  }
});

test("readerDeliveryScan processes live witness promptly while 1-slot background admission gate is permanently parked", async () => {
  let parkBackground = false;
  let parkedCalls = 0;
  const parkCleanup = new AbortController();
  const admission: NativeReadAdmission = (signal, lane) => {
    if (lane === "background" && parkBackground) {
      parkedCalls++;
      return new Promise<() => void>((_resolve, reject) => {
        const abort = () => reject(signal.reason ?? new Error("parked"));
        if (signal.aborted) abort();
        else {
          signal.addEventListener("abort", abort, { once: true });
          parkCleanup.signal.addEventListener("abort", abort, { once: true });
        }
      });
    }
    return Promise.resolve(() => {});
  };
  const f = await openDeliverySinkFixture(
    `
    INSERT INTO session_v2 VALUES
      ('ses_parent','p','/repo',NULL,1,200,200,'succeeded','Parent'),
      ('ses_child','p','/repo','ses_parent',2,150,150,'succeeded','Child');
    INSERT INTO session_message VALUES
      ('msg_idle','ses_child','idle',1,150,150,'{"outcome":"succeeded"}');
  `,
    { admission },
  );
  const signal = new AbortController().signal;
  try {
    // Establish verified reader source via initial scan while background admission is open.
    for (let i = 0; i < 20; i++) {
      const page = await f.sink.readerInitialScan(10, signal, () => {});
      if (page.done) break;
    }
    // Permanently park the 1-slot "background" native read admission gate.
    parkBackground = true;

    f.native.exec(`
      INSERT INTO session_message VALUES
        ('msg_live_receipt','ses_parent','synthetic',2,220,220,
          '{"metadata":{"source":"subagent","state":"completed","childID":"ses_child"}}');
      UPDATE session_v2 SET time_updated=220 WHERE id='ses_parent';
    `);
    await f.observations.remember({
      parentID: "opcv2-ses_parent" as SessionID,
      witness: { id: "msg_live_receipt" },
    }, signal);

    const step = await f.sink.readerDeliveryScan(10, signal, () => {});
    const delivered = step.report?.sessions?.find((s) =>
      s.id === "opcv2-ses_child"
    );
    assertEquals(
      delivered?.activity?.delivered?.receipt,
      "msg_live_receipt",
    );
    assertEquals(
      parkedCalls,
      0,
      "readerDeliveryScan must not queue behind the background admission gate",
    );
    assertEquals(await f.observations.pending(10, signal), []);
  } finally {
    parkCleanup.abort();
    await f.close();
  }
});

test("coalesced plain parent observation still runs tail scan and retires after a non-subagent witness on the same parent", async () => {
  const f = await openDeliverySinkFixture(`
    INSERT INTO session_v2 VALUES
      ('ses_parent','p','/repo',NULL,1,200,200,'succeeded','Parent'),
      ('ses_child_0','p','/repo','ses_parent',2,120,120,'succeeded','Child 0'),
      ('ses_child_1','p','/repo','ses_parent',3,250,250,'succeeded','Child 1');
    INSERT INTO session_message VALUES
      ('msg_child0_idle','ses_child_0','idle',1,120,120,'{"outcome":"succeeded"}'),
      ('msg_child1_idle','ses_child_1','idle',1,250,250,'{"outcome":"succeeded"}'),
      ('msg_a1','ses_parent','assistant',1,100,100,'{}');
  `);
  const signal = new AbortController().signal;
  try {
    // Finish initial scan so opcv2_delivery_scan is complete=1 at seq=1, revision=200.
    for (let i = 0; i < 20; i++) {
      const page = await f.sink.readerInitialScan(10, signal, () => {});
      if (page.done) break;
    }

    // Append both a non-subagent user message and a subagent receipt, advancing parent revision.
    f.native.exec(`
      INSERT INTO session_message VALUES
        ('msg_user','ses_parent','user',2,260,260,'{"content":[{"type":"text","text":"hello"}]}'),
        ('msg_child1_receipt','ses_parent','synthetic',3,270,270,
          '{"metadata":{"source":"subagent","state":"completed","childID":"ses_child_1"}}');
      UPDATE session_v2 SET time_updated=270 WHERE id='ses_parent';
    `);

    const parentID = "opcv2-ses_parent" as SessionID;
    // Queue both a plain { parentID } observation and a non-subagent witness on the same parent.
    await f.observations.remember({ parentID }, signal);
    await f.observations.remember(
      { parentID, witness: { id: "msg_user" } },
      signal,
    );

    // Step 1 drains the O(1) witness first and retires only the witness key.
    const step1 = await f.sink.readerDeliveryScan(10, signal, () => {});
    assertEquals(step1.report?.sessions, []);
    assertEquals(step1.done, false);
    const afterWitness = await f.observations.pending(10, signal);
    assertEquals(
      afterWitness.map((item) => item.observation),
      [{ parentID }],
      "plain observation key must stay pending until its tail scan completes",
    );

    // Subsequent steps must still run the plain observation's tail scan, emit child 1, and retire the plain key.
    const emitted: import("@otk/contract").SessionFact[] = [];
    for (let i = 0; i < 10; i++) {
      const page = await f.sink.readerDeliveryScan(10, signal, () => {});
      if (page.report?.sessions) emitted.push(...page.report.sessions);
      if (page.done) break;
    }
    const delivered = emitted.find((s) =>
      s.id === "opcv2-ses_child_1" &&
      s.activity?.delivered?.receipt === "msg_child1_receipt"
    );
    assert(
      delivered,
      "coalesced plain observation must still scan tail and deliver ses_child_1",
    );
    assertEquals(
      await f.observations.pending(10, signal),
      [],
      "plain observation key must be retired from plugin_storage after tail scan finishes",
    );
  } finally {
    await f.close();
  }
});

test("unmatched witness falls back to full scan to recover an earlier receipt past the saved cursor while keeping witness-first priority", async () => {
  const f = await openDeliverySinkFixture(`
    INSERT INTO session_v2 VALUES
      ('ses_parent','p','/repo',NULL,1,200,200,'succeeded','Parent'),
      ('ses_child_0','p','/repo','ses_parent',2,120,120,'succeeded','Child 0'),
      ('ses_child_late','p','/repo','ses_parent',3,150,NULL,NULL,'Child Late'),
      ('ses_parent_b','p','/repo',NULL,4,200,200,'succeeded','Parent B'),
      ('ses_child_b','p','/repo','ses_parent_b',5,160,160,'succeeded','Child B');
    INSERT INTO session_message VALUES
      ('msg_child0_idle','ses_child_0','idle',1,120,120,'{"outcome":"succeeded"}'),
      ('msg_a1','ses_parent','assistant',1,100,100,'{}'),
      ('msg_receipt_early','ses_parent','synthetic',2,180,180,
        '{"metadata":{"source":"subagent","state":"completed","childID":"ses_child_late"}}'),
      ('msg_later','ses_parent','assistant',3,190,190,'{}'),
      ('msg_child_b_idle','ses_child_b','idle',1,160,160,'{"outcome":"succeeded"}'),
      ('msg_b_receipt','ses_parent_b','synthetic',1,170,170,
        '{"metadata":{"source":"subagent","state":"completed","childID":"ses_child_b"}}');
  `);
  const signal = new AbortController().signal;
  try {
    // Initial scan advances opcv2_delivery_scan past seq=2 (cursor=[3, MAX]) while ses_child_late has no idle yet.
    for (let i = 0; i < 20; i++) {
      const page = await f.sink.readerInitialScan(10, signal, () => {});
      if (page.done) break;
    }
    assertEquals(
      f.store.prepare(
        "SELECT cursor, complete FROM opcv2_delivery_scan WHERE parent_id=?",
      ).get("opcv2-ses_parent"),
      { cursor: "[3,9007199254740991]", complete: 1 },
    );

    // Trigger an unmatched witness for the earlier receipt while child terminal is still missing.
    await f.observations.remember({
      parentID: "opcv2-ses_parent" as SessionID,
      witness: { id: "msg_receipt_early" },
    }, signal);
    const step1 = await f.sink.readerDeliveryScan(10, signal, () => {});
    assertEquals(step1.done, false);
    assertEquals((await f.observations.pending(10, signal)).length, 1);

    // Now commit ses_child_late's idle (at time 150 <= receipt time 180) without adding any message on ses_parent,
    // and also queue a fresh witness for ses_parent_b to prove witness-first priority still wins over the full scan.
    f.native.exec(`
      INSERT INTO session_message VALUES
        ('msg_late_idle','ses_child_late','idle',1,150,150,'{"outcome":"succeeded"}');
      UPDATE session_v2 SET time_idle=150, idle_outcome='succeeded', time_updated=150 WHERE id='ses_child_late';
    `);
    await f.observations.remember({
      parentID: "opcv2-ses_parent_b" as SessionID,
      witness: { id: "msg_b_receipt" },
    }, signal);

    // Step 2 must drain parent B's O(1) witness ahead of parent A's fallback full scan.
    const step2 = await f.sink.readerDeliveryScan(10, signal, () => {});
    assertEquals(
      step2.report?.sessions?.find((s) => s.id === "opcv2-ses_child_b")
        ?.activity?.delivered?.receipt,
      "msg_b_receipt",
    );

    // Drain remaining steps: parent A's fallback full scan resets to seq=0 and recovers msg_receipt_early.
    const emitted: import("@otk/contract").SessionFact[] = [];
    for (let i = 0; i < 10; i++) {
      const page = await f.sink.readerDeliveryScan(10, signal, () => {});
      if (page.report?.sessions) emitted.push(...page.report.sessions);
      if (page.done) break;
    }
    const recovered = emitted.find((s) =>
      s.id === "opcv2-ses_child_late" &&
      s.activity?.delivered?.receipt === "msg_receipt_early"
    );
    assert(
      recovered,
      "unmatched witness fallback must run a full scan from seq 0 to recover earlier receipt",
    );
    assertEquals(await f.observations.pending(10, signal), []);
  } finally {
    await f.close();
  }
});

test("transient retirement failure releases loaded observation keys and resets cursor so next scan retries and retires cleanly", async () => {
  let failOnce = true;
  const f = await openDeliverySinkFixture(
    `
    INSERT INTO session_v2 VALUES
      ('ses_parent','p','/repo',NULL,1,300,300,'succeeded','Parent'),
      ('ses_child_1','p','/repo','ses_parent',2,150,150,'succeeded','Child 1'),
      ('ses_child_2','p','/repo','ses_parent',3,250,250,'succeeded','Child 2');
    INSERT INTO session_message VALUES
      ('msg_idle_1','ses_child_1','idle',1,150,150,'{"outcome":"succeeded"}'),
      ('msg_idle_2','ses_child_2','idle',1,250,250,'{"outcome":"succeeded"}'),
      ('msg_r1','ses_parent','synthetic',1,160,160,
        '{"metadata":{"source":"subagent","state":"completed","childID":"ses_child_1"}}'),
      ('msg_r2','ses_parent','synthetic',2,260,260,
        '{"metadata":{"source":"subagent","state":"completed","childID":"ses_child_2"}}');
  `,
    {
      wrapStorage(inner) {
        return {
          ...inner,
          batch(input, call) {
            if (
              failOnce &&
              input.writes.some((write) => write.kind === "delete")
            ) {
              failOnce = false;
              return Promise.reject(new Error("transient retire failure"));
            }
            return inner.batch(input, call);
          },
        };
      },
    },
  );
  const signal = new AbortController().signal;
  try {
    const parentID = "opcv2-ses_parent" as SessionID;
    await f.observations.remember(
      { parentID, witness: { id: "msg_r1" } },
      signal,
    );
    await f.observations.remember(
      { parentID, witness: { id: "msg_r2" } },
      signal,
    );

    // limit=1 advances #observationCursor past key 1; retirement rejects once.
    await assertRejects(
      () => f.sink.readerDeliveryScan(1, signal, () => {}),
      Error,
      "transient retire failure",
    );
    assertEquals(
      (await f.observations.pending(10, signal)).length,
      2,
      "both durable keys must remain in storage after failed retire",
    );

    // Subsequent scans must re-load key 1 (not stranded in #loadedObservationKeys or skipped by cursor)
    // and retire both keys cleanly.
    const emitted: import("@otk/contract").SessionFact[] = [];
    for (let i = 0; i < 10; i++) {
      const page = await f.sink.readerDeliveryScan(1, signal, () => {});
      if (page.report?.sessions) emitted.push(...page.report.sessions);
      if (page.done) break;
    }
    assertEquals(
      emitted.some((s) =>
        s.id === "opcv2-ses_child_1" &&
        s.activity?.delivered?.receipt === "msg_r1"
      ),
      true,
      "retried key 1 must re-run and emit ses_child_1",
    );
    assertEquals(
      emitted.some((s) =>
        s.id === "opcv2-ses_child_2" &&
        s.activity?.delivered?.receipt === "msg_r2"
      ),
      true,
      "key 2 must also emit ses_child_2",
    );
    assertEquals(
      await f.observations.pending(10, signal),
      [],
      "all durable observation keys must retire cleanly after retry",
    );
  } finally {
    await f.close();
  }
});
