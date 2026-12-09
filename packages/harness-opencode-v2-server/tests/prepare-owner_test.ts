// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { OperationFailure } from "@otk/protocol";
import { DatabaseSync } from "node:sqlite";
import { OpencodeV2DigestSink } from "../digest.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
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
  await register();
  return {
    db,
    file,
    sink,
    signal,
    counts: () => [infos, projects],
    gets: () => gets,
    replaceRegistration: () => {
      pid++;
      return register();
    },
    terminals: (after = "") =>
      sink.readers["supervision.terminals"]!({ after }, signal),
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
  const { db, file, signal, sink } = f;
  try {
    await sink.identities(["opcv2-ses_one"], signal);
    const baseline = f.counts();
    for (let n = 0; n < 4; n++) {
      assertEquals(await sink.identities(["opcv2-ses_one"], signal), [{
        id: "opcv2-ses_one",
        directory: "/repo",
      }]);
    }
    assertEquals(f.counts(), baseline);
    const transcript = sink.readers["opcv2.transcript"]!;
    await transcript({ sessionID: "opcv2-ses_one", messages: [] }, signal);
    await transcript({ sessionID: "opcv2-ses_one", messages: [] }, signal);
    assertEquals(f.gets(), 1);
    const head = sink.readers["opcv2.transcript.head"]!;
    await head({ sessionID: "opcv2-ses_one" }, signal);
    db.exec("UPDATE session_v2 SET time_updated=2");
    await head({ sessionID: "opcv2-ses_one" }, signal);
    assertEquals(
      f.gets(),
      1,
      "Head checks use keyed identity proof, not a native HTTP read after every database write",
    );
    await transcript({ sessionID: "opcv2-ses_one", messages: [] }, signal);
    assertEquals(f.gets(), 2);
    // A terminal inventory refreshes its source proof once, at its first page;
    // continuation pages never repeat discovery or the project list.
    const before = f.counts()[1];
    assertEquals(await f.terminals(), [], "proven empty inventory");
    assertEquals(f.counts()[1], before + 1);
    const refreshed = f.counts();
    for (const after of ["opcv2-ses_a", "opcv2-ses_b", "opcv2-ses_c"]) {
      assertEquals(await f.terminals(after), []);
    }
    assertEquals(f.counts(), refreshed);
    await f.replaceRegistration();
    await sink.identities(["opcv2-ses_one"], signal);
    assertEquals(f.counts()[1], refreshed[1] + 1);
    sink.connection(1);
    await sink.identities(["opcv2-ses_one"], signal);
    assertEquals(f.counts()[1], refreshed[1] + 2);
    await Deno.writeTextFile(file, "{");
    await assertRejects(() => sink.identities(["opcv2-ses_one"], signal));
  } finally {
    await f.close();
  }
});

const originalProjects = [{ id: "p", canonical: "/repo" }];
const insertedProjects = [...originalProjects, {
  id: "scratch",
  canonical: "/scratch",
}];

Deno.test("V2 keyed terminal history uses the scan's eligibility and source proof", async () => {
  const f = await fixture();
  try {
    f.db.exec(`UPDATE session_v2 SET time_idle=2, idle_outcome='succeeded';
      INSERT INTO session_v2 (id,project_id,directory,time_created,time_updated,time_idle)
      VALUES ('ses_idle','p','/repo',1,2,2)`);
    const page = await f.terminals();
    assertEquals(page.map(({ id }) => id), ["opcv2-ses_one"]);
    const read = f.sink.readers["supervision.terminalsByID"]!;
    const ids = ["opcv2-ses_idle", "opcv2-ses_one", "opcv2-ses_missing"];
    const proof = f.counts();
    assertEquals(await read({ ids }, f.signal), page);
    assertEquals(f.counts(), proof);
    await Deno.writeTextFile(f.file, "{");
    await assertRejects(() => read({ ids }, f.signal));
  } finally {
    await f.close();
  }
});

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
    const rows = await f.terminals();
    assertEquals(rows.map((row) => [row.id, row.activity?.terminal]), [
      ["opcv2-ses_one", 2],
    ]);
    assertEquals(f.counts()[1], 4, "three committed inserts, then stability");
    assertEquals(await f.terminals(rows[0].id), [], "proven end of inventory");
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
    await f.sink.identities(["opcv2-ses_one"], f.signal);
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
    await f.sink.identities(["opcv2-ses_one"], f.signal);
    assertEquals((await f.terminals()).map((row) => row.id), ["opcv2-ses_one"]);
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
  const terminal = f.terminals().then(
    (rows) => ({ rows }),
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
    assertEquals(await terminal, { rows: [] });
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
    const earlier = f.terminals().catch((error) => error);
    await captured.promise;
    assertEquals(await f.terminals(), []);
    release.resolve();
    await earlier;
    const reads = f.counts();
    assertEquals(await f.terminals("opcv2-ses_one"), []);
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
