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
    const transcript = sink.readers["opcv2.transcript"]!;
    await transcript({ sessionID: "opcv2-ses_one", messages: [] }, signal);
    await transcript({ sessionID: "opcv2-ses_one", messages: [] }, signal);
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
    await transcript({ sessionID: "opcv2-ses_one", messages: [] }, signal);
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
