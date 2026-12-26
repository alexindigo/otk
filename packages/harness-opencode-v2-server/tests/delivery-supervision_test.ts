// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { deliverySchema } from "../delivery.ts";
import { deliveryCoversTerminal } from "../metadata.ts";
import { OpencodeV2DigestSink } from "../digest.ts";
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
