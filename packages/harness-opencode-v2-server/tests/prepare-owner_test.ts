// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID } from "@otk/contract";
import { sessionIdentity } from "../../../core/reports/hosted-reads.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import { DatabaseSync } from "node:sqlite";
import { OpencodeV2DigestSink } from "../digest.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import { readNativeTranscriptHead } from "../native-transcript-position.ts";
import { cfg } from "../../../tests/support/config.ts";

async function fixture(
  list: (
    db: DatabaseSync,
    request: number,
  ) => Response | Promise<Response> = () =>
    Response.json([{ id: "p", canonical: "/repo" }]),
) {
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
      const url = new URL(request.url);
      if (url.pathname === "/api/info") {
        infos++;
        return Response.json({ version: "2.2.6", pid });
      }
      if (url.pathname === "/api/session/ses_one") {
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
      if (url.pathname === "/api/project") {
        assertEquals(url.searchParams.get("archived"), "true");
        return list(db, ++projects);
      }
      return Response.json([]);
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
  function terminals(limit = 1) {
    return sink.readerInitialScan(limit, signal, function retire() {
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
  await register();
  return {
    root,
    db,
    file,
    sink,
    signal,
    counts: () => [infos, projects],
    gets: () => gets,
    retired: () => retired,
    replaceRegistration: () => {
      pid++;
      return register();
    },
    terminals,
    identity,
    transcript,
    async close() {
      await sink.close();
      await server.shutdown();
      db.close();
      store.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

Deno.test("V2 SQL reads reuse proven registration generations and reprove replacements", async () => {
  const f = await fixture();
  const { db, file, signal, sink, root, identity, transcript, terminals } = f;
  try {
    await identity();
    const baseline = f.counts();
    for (let n = 0; n < 4; n++) {
      assertEquals(await identity(), [{
        id: "opcv2-ses_one",
        directory: "/repo",
      }]);
    }
    assertEquals(f.counts(), baseline);
    await transcript();
    await transcript();
    assertEquals(f.gets(), 1);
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
      f.gets(),
      1,
      "Head checks use keyed identity proof, not a native HTTP read after every database write",
    );
    await transcript();
    assertEquals(f.gets(), 2);
    // A terminal inventory refreshes its source proof once, at its first page;
    // continuation pages never repeat discovery or the project list.
    const before = f.counts()[1];
    db.exec("UPDATE session_v2 SET time_idle=10,idle_outcome='succeeded'");
    assertEquals(
      (await terminals()).report?.sessions?.[0].activity?.terminal?.terminal,
      10,
    );
    assertEquals(f.counts()[1], before + 1);
    const refreshed = f.counts();
    assertEquals((await terminals()).report?.complete, undefined);
    assertEquals((await terminals()).report?.complete, {
      scope: { kind: "terminals" },
      ids: ["opcv2-ses_one" as SessionID],
      authority: "current",
    });
    assertEquals(f.counts(), refreshed);
    await terminals();
    const renewed = f.counts()[1];
    await f.replaceRegistration();
    await assertRejects(terminals);
    assertEquals(f.retired(), 1);
    await identity();
    assertEquals(f.counts()[1], renewed + 1);
    sink.connection(1);
    await identity();
    assertEquals(f.counts()[1], renewed + 2);
    await terminals();
    sink.connection(2);
    await assertRejects(terminals);
    assertEquals(f.retired(), 2);
    await terminals();
    await Deno.rename(root + "/native.db", root + "/retired.db");
    await assertRejects(terminals);
    assertEquals(f.retired(), 3);
    assertEquals(await terminals(), { done: true });
    await Deno.writeTextFile(file, "{");
    await assertRejects(identity);
  } finally {
    await f.close();
  }
});

const originalProjects = [{ id: "p", canonical: "/repo" }];
const insertedProjects = [...originalProjects, {
  id: "scratch",
  canonical: "/scratch",
}];

Deno.test("V2 terminal inventory reproves after a project insert between API snapshot and SQL proof", async () => {
  const f = await fixture((db, request) => {
    const snapshot = projectSnapshot(db);
    if (request <= 3) {
      db.prepare("INSERT INTO project VALUES(?,?)").run(
        `scratch-${request}`,
        `/scratch-${request}`,
      );
    }
    return snapshot;
  });
  try {
    f.db.exec("UPDATE session_v2 SET time_idle=2, idle_outcome='succeeded'");
    const first = await f.terminals(10);
    assertEquals(
      first.report?.sessions?.map((row) => [
        row.id,
        row.activity?.terminal?.terminal,
      ]),
      [["opcv2-ses_one" as SessionID, 2]],
    );
    assertEquals(f.counts()[1], 4, "three committed inserts, then stability");
    const done = await f.terminals(10);
    assertEquals(done.report?.complete, {
      scope: { kind: "terminals" },
      ids: ["opcv2-ses_one" as SessionID],
      authority: "current",
    });
    assertEquals(f.counts()[1], 4, "continuation reuses the proven source");
  } finally {
    await f.close();
  }
});

Deno.test("V2 terminal inventory rejects persistent tuple mismatch instead of reporting empty", async () => {
  const f = await fixture((_db, request) =>
    Response.json(
      request === 1 ? originalProjects : [{ id: "p", canonical: "/wrong" }],
    )
  );
  try {
    await f.identity();
    const error = await assertRejects(() => f.terminals(), OperationFailure);
    assertEquals(error.code, "native.unavailable");
    assertEquals(
      f.counts()[1],
      2,
      "a stable mismatch fails on the first fresh comparison",
    );
  } finally {
    await f.close();
  }
});

function projectSnapshot(db: DatabaseSync): Response {
  return Response.json(
    db.prepare("SELECT id, worktree AS canonical FROM project").all(),
  );
}

Deno.test("V2 terminal inventory retries a changed data version even when project tuples still match", async () => {
  const f = await fixture((db, request) => {
    const snapshot = projectSnapshot(db);
    if (request === 2) {
      db.exec("UPDATE session_v2 SET time_idle=2, idle_outcome='succeeded'");
    }
    return snapshot;
  });
  try {
    await f.identity();
    const first = await f.terminals(10);
    assertEquals(
      first.report?.sessions?.map((row) => row.id),
      ["opcv2-ses_one"],
    );
    assertEquals(
      f.counts()[1],
      3,
      "the first terminal proof ignores cached proof",
    );
  } finally {
    await f.close();
  }
});

Deno.test("V2 readiness project inventory does not wait for a quiet database", async () => {
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture((db, request) => {
    const snapshot = projectSnapshot(db);
    if (request === 1) {
      captured.resolve();
      return release.promise.then(() => snapshot);
    }
    if (request === 2) {
      db.exec("INSERT INTO project VALUES('scratch','/scratch')");
    }
    return snapshot;
  });
  const terminal = f.terminals(10).then(
    (step) => ({ step }),
    (error) => ({ error }),
  );
  try {
    await captured.promise;
    const { projects } = await f.sink.projects(f.signal);
    assertEquals(
      projects.map(({ directory, authority }) => [directory, authority]),
      [
        ["/repo", "unknown"],
      ],
    );
    assertEquals(
      f.counts()[1],
      2,
      "readiness takes the API fallback without waiting for history",
    );
    release.resolve();
    const result = await terminal;
    assertEquals(
      "step" in result ? result.step.report?.sessions : undefined,
      [],
    );
    assertEquals(
      f.counts()[1],
      3,
      "readiness fallback did not supersede the terminal proof",
    );
  } finally {
    release.resolve();
    await terminal;
    await f.close();
  }
});

Deno.test("V2 terminal inventory rejects duplicate tuples instead of overlooking a missing project", async () => {
  const f = await fixture(() =>
    Response.json([...originalProjects, ...originalProjects])
  );
  try {
    f.db.exec("INSERT INTO project VALUES('scratch','/scratch')");
    const error = await assertRejects(() => f.terminals(), OperationFailure);
    assertEquals(error.code, "native.unavailable");
    assertEquals(f.counts()[1], 1);
  } finally {
    await f.close();
  }
});

Deno.test("a stale V2 project reply cannot retire a newer proven owner", async () => {
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture(async (db, request) => {
    if (request === 1) {
      const snapshot = Response.json(originalProjects);
      db.exec("INSERT INTO project VALUES('scratch','/scratch')");
      captured.resolve();
      await release.promise;
      return snapshot;
    }
    return Response.json(insertedProjects);
  });
  try {
    const earlier = f.terminals(10).catch((error) => error);
    await captured.promise;
    assertEquals((await f.terminals(10)).report?.sessions, []);
    release.resolve();
    await earlier;
    const reads = f.counts();
    assertEquals((await f.terminals(10)).report?.complete, {
      scope: { kind: "terminals" },
      ids: [],
      authority: "current",
    });
    assertEquals(
      f.counts(),
      reads,
      "the continuation still has the newer proof",
    );
  } finally {
    release.resolve();
    await f.close();
  }
});
