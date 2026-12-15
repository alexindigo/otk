// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID } from "@otk/contract";
import { sessionIdentity } from "../../../core/reports/hosted-reads.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { OpencodeV2DigestSink } from "../digest.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import { readNativeTranscriptHead } from "../native-transcript-position.ts";
import { cfg } from "../../../tests/support/config.ts";

Deno.test("V2 SQL reads reuse proven registration generations and reprove replacements", async () => {
  const root = await Deno.makeTempDir({ prefix: "v2-prepare-" });
  const db = new DatabaseSync(root + "/native.db");
  const store = new DatabaseSync(":memory:");
  for (const migration of opencodeV2DigestMigrations.migrations) {
    store.exec(await Deno.readTextFile(migration.sql));
  }
  db.exec(
    "CREATE TABLE project(id TEXT,worktree TEXT); INSERT INTO project VALUES('p','/repo'); CREATE TABLE session_v2(id TEXT,project_id TEXT,directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER,time_idle INTEGER,idle_outcome TEXT); INSERT INTO session_v2 VALUES('ses_one','p','/repo',NULL,1,1,NULL,NULL);",
  );
  db.exec(
    "CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT); CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,call_id TEXT,data TEXT);",
  );
  let infos = 0, projects = 0, gets = 0, pid = 42;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      if (new URL(request.url).pathname === "/api/info") {
        infos++;
        return Response.json({ version: "2.2.6", pid });
      }
      if (new URL(request.url).pathname === "/api/session/ses_one") {
        gets++;
        return Response.json({
          data: {
            id: "ses_one",
            projectID: "p",
            location: { directory: "/repo" },
            time: { created: 1 },
            cost: 0,
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
        });
      }
      projects++;
      return Response.json([{ id: "p", canonical: "/repo" }]);
    },
  );
  const file = root + "/service.json";
  const register = () =>
    Deno.writeTextFile(
      file,
      JSON.stringify({
        url: `http://127.0.0.1:${server.addr.port}`,
        version: "2.2.6",
        pid,
      }),
    );
  const settings = cfg();
  const sink = new OpencodeV2DigestSink(
    {
      serviceFile: file,
      db: root + "/native.db",
      requestms: 1000,
      attachments: settings.attachments,
    },
    settings.digest,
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
  );
  const signal = new AbortController().signal;
  let retired = 0;
  function terminals() {
    return sink.readerInitialScan(1, signal, function retire() {
      retired++;
    });
  }
  async function identity() {
    const { items } = await sink.identities({
      ids: ["opcv2-ses_one" as SessionID],
    }, signal);
    return items.map(sessionIdentity);
  }
  function transcript() {
    return sink.transcriptMetadata("opcv2-ses_one", [], signal);
  }
  try {
    await register();
    await identity();
    const baseline = [infos, projects];
    for (let n = 0; n < 4; n++) {
      assertEquals(await identity(), [{
        id: "opcv2-ses_one",
        directory: "/repo",
      }]);
    }
    assertEquals([infos, projects], baseline);
    await transcript();
    await transcript();
    assertEquals(gets, 1);
    const native = {
      path: "/native/service.db",
      files: {
        local: () => Promise.resolve({ path: root + "/native.db" }),
        shared: () => Promise.reject(new Error("Unexpected storage lookup")),
      },
    };
    await readNativeTranscriptHead(
      native,
      { sessionID: "opcv2-ses_one" },
      signal,
    );
    db.exec("UPDATE session_v2 SET time_updated=2");
    await readNativeTranscriptHead(
      native,
      { sessionID: "opcv2-ses_one" },
      signal,
    );
    assertEquals(
      gets,
      1,
      "Head checks use keyed identity proof, not a native HTTP read after every database write",
    );
    await transcript();
    assertEquals(gets, 2);
    // A terminal inventory refreshes its source proof once, at its first page;
    // continuation pages never repeat discovery or the project list.
    const before = projects;
    db.exec("UPDATE session_v2 SET time_idle=10,idle_outcome='succeeded'");
    assertEquals(
      (await terminals()).report?.sessions?.[0].activity?.terminal?.terminal,
      10,
    );
    assertEquals(projects, before + 1);
    const refreshed = [infos, projects];
    assertEquals((await terminals()).report?.complete, undefined);
    assertEquals((await terminals()).report?.complete, {
      scope: { kind: "terminals" },
      ids: ["opcv2-ses_one" as SessionID],
      authority: "current",
    });
    assertEquals([infos, projects], refreshed);
    await terminals();
    const renewed = projects;
    pid++;
    await register();
    await assertRejects(terminals);
    assertEquals(retired, 1);
    await identity();
    assertEquals(projects, renewed + 1);
    sink.connection(1);
    await identity();
    assertEquals(projects, renewed + 2);
    await terminals();
    sink.connection(2);
    await assertRejects(terminals);
    assertEquals(retired, 2);
    await terminals();
    await Deno.rename(root + "/native.db", root + "/retired.db");
    await assertRejects(terminals);
    assertEquals(retired, 3);
    assertEquals(await terminals(), { done: true });
    await Deno.writeTextFile(file, "{");
    await assertRejects(identity);
  } finally {
    await sink.close();
    await server.shutdown();
    db.close();
    store.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("replacement reader republishes delivery update if previous reader drops report during retire", async () => {
  const root = await Deno.makeTempDir({ prefix: "v2-delivery-replay-" });
  const db = new DatabaseSync(root + "/native.db");
  const store = new DatabaseSync(":memory:");
  for (const migration of opencodeV2DigestMigrations.migrations) {
    store.exec(await Deno.readTextFile(migration.sql));
  }
  db.exec(`
    CREATE TABLE project(id TEXT, worktree TEXT);
    INSERT INTO project VALUES ('p', '/repo');
    CREATE TABLE session_v2(id TEXT, project_id TEXT, directory TEXT, parent_id TEXT,
      time_created INTEGER, time_updated INTEGER, time_idle INTEGER, idle_outcome TEXT, title TEXT);
    INSERT INTO session_v2 VALUES
      ('ses_parent', 'p', '/repo', NULL, 1, 50, NULL, NULL, 'Parent'),
      ('ses_child', 'p', '/repo', 'ses_parent', 1, 20, 20, 'succeeded', 'Child');
    CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT, seq INTEGER,
      time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE session_part(message_id TEXT, session_id TEXT, ordinal INTEGER,
      type TEXT, call_id TEXT, data TEXT);
    INSERT INTO session_message VALUES
      ('msg_idle', 'ses_child', 'idle', 1, 20, 20, '{"outcome":"succeeded"}');
  `);
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      return Response.json([{ id: "p", canonical: "/repo" }]);
    },
  );
  const file = root + "/service.json";
  await Deno.writeTextFile(
    file,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const settings = cfg();
  const records = new Map<string, unknown>();
  let abortOnRetire: AbortController | undefined;
  const storagePort: import("@otk/contract").Storage = {
    get: ({ key }) =>
      Promise.resolve(records.has(key) ? { value: records.get(key) } : {}),
    put: ({ key, value }) => {
      records.set(key, value);
      return Promise.resolve({});
    },
    delete: ({ key }) => {
      records.delete(key);
      return Promise.resolve({});
    },
    scan: ({ prefix = "" }) =>
      Promise.resolve({
        items: [...records.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value })),
      }),
    batch: ({ writes }) => {
      for (const write of writes) {
        if (write.kind === "delete") records.delete(write.key);
        else records.set(write.key, write.value);
      }
      // Simulate reader replacement occurring right as retire() commits.
      abortOnRetire?.abort(new DOMException("Replaced", "AbortError"));
      return Promise.resolve({});
    },
  };
  const makeSink = () =>
    new OpencodeV2DigestSink(
      {
        serviceFile: file,
        db: root + "/native.db",
        requestms: 1000,
        attachments: settings.attachments,
      },
      settings.digest,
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
      { records: storagePort },
    );
  const first = makeSink();
  const second = makeSink();
  try {
    const signal = new AbortController().signal;
    // Complete initial scan first so opcv2_delivery_scan has complete=1 for ses_parent.
    for (let i = 0; i < 20; i++) {
      const page = await first.readerInitialScan(10, signal, () => {});
      if (page.done) break;
    }
    // Now a new receipt and observation arrive on the already-complete parent.
    db.exec(`
      INSERT INTO session_message VALUES
        ('msg_receipt', 'ses_parent', 'synthetic', 2, 25, 25,
          '{"metadata":{"source":"subagent","state":"completed","childID":"ses_child"}}');
    `);
    records.set("native.delivery.obs1", {
      parentID: "opcv2-ses_parent",
      witness: { id: "msg_receipt" },
    });
    const controller = abortOnRetire = new AbortController();
    // Generation 1 processes the observation, retires it, and is replaced before host receipt.
    await first.readerDeliveryScan(10, controller.signal, () => {}).catch(
      () => {},
    );
    assertEquals(records.size, 0);
    // Replacement generation 2 runs readerInitialScan and must still emit the delivery fact.
    abortOnRetire = undefined;
    const emitted: import("@otk/contract").SessionFact[] = [];
    for (let i = 0; i < 20; i++) {
      const page = await second.readerInitialScan(10, signal, () => {});
      if (page.report?.sessions) emitted.push(...page.report.sessions);
      if (page.done) break;
    }
    const child = emitted.find((s) =>
      s.id === "opcv2-ses_child" &&
      s.activity?.delivered?.receipt === "msg_receipt"
    );
    assertEquals(child?.activity?.delivered?.receipt, "msg_receipt");
  } finally {
    await first.close();
    await second.close();
    await server.shutdown();
    db.close();
    store.close();
    await Deno.remove(root, { recursive: true });
  }
});
