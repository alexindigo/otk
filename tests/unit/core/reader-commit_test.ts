// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { DigestDb, digestMigrations } from "@otk/store";
import { ReaderCommitCoordinator } from "../../../core/digest/reader-commit.ts";

const providerMigrations = {
  feature: "fixture-commit",
  migrations: [{
    version: 1,
    sql:
      "CREATE TABLE cp (session_id TEXT PRIMARY KEY, dirty INTEGER NOT NULL)",
  }],
};

Deno.test("reader commit coordinator invalidates provider checkpoints when projection commit fails", async function testCommitRollback() {
  const root = await Deno.makeTempDir();
  const providerRoot = `${root}/provider`;
  let db: DigestDb | undefined;
  let providerDb: DigestDb | undefined;
  try {
    db = new DigestDb(root, [digestMigrations], { busyms: 0 });
    providerDb = new DigestDb(providerRoot, [providerMigrations], {
      busyms: 0,
    });
    const coordinator = new ReaderCommitCoordinator(
      db,
      providerDb,
      "fixture-commit",
    );
    const invalidated: string[] = [];
    // Simulate a failure in digest.db after providerDb commits inside transact.
    const originalExec = db.connection.exec.bind(db.connection);
    let failNextCommit = false;
    db.connection.exec = ((sql: string) => {
      if (failNextCommit && sql.trim().toUpperCase() === "COMMIT") {
        failNextCommit = false;
        throw new Error("simulated projection commit failure");
      }
      return originalExec(sql);
    }) as typeof db.connection.exec;

    assertThrows(() => {
      failNextCommit = true;
      coordinator.transact(
        () => {
          providerDb!.connection.exec("INSERT INTO cp VALUES ('s1', 0)");
          coordinator.recordWrite("s1");
        },
        (sessionID) => {
          invalidated.push(sessionID);
          providerDb!.connection.prepare(
            "UPDATE cp SET dirty=1 WHERE session_id=?",
          ).run(sessionID);
        },
      );
    }, Error);

    assertEquals(invalidated, ["s1"]);
    assertEquals(
      providerDb.connection.prepare(
        "SELECT dirty FROM cp WHERE session_id='s1'",
      )
        .get()?.dirty,
      1,
    );
  } finally {
    await db?.close();
    await providerDb?.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("reader commit coordinator reconciles incomplete commit pairs on restart without invalidating complete pairs", async function testRestartRecovery() {
  const root = await Deno.makeTempDir();
  const providerRoot = `${root}/provider`;
  let db: DigestDb | undefined;
  let providerDb: DigestDb | undefined;
  try {
    db = new DigestDb(root, [digestMigrations], { busyms: 0 });
    providerDb = new DigestDb(providerRoot, [providerMigrations], {
      busyms: 0,
    });
    const first = new ReaderCommitCoordinator(db, providerDb, "fixture-commit");
    // Normal completed transaction leaves no pending invalidation.
    first.transact(() => {
      providerDb!.connection.exec("INSERT INTO cp VALUES ('ok', 0)");
      first.recordWrite("ok");
    }, () => {});
    // Simulate a crash after providerDb committed 'lost' but before db committed.
    providerDb.connection.exec("INSERT INTO cp VALUES ('lost', 0)");
    providerDb.connection.prepare(
      "INSERT INTO otk_reader_pending_commit(token, session_id) VALUES('tok-lost', 'lost')",
    ).run();
    // Simulate a crash after both committed 'both' before marker cleanup.
    providerDb.connection.exec("INSERT INTO cp VALUES ('both', 0)");
    providerDb.connection.prepare(
      "INSERT INTO otk_reader_pending_commit(token, session_id) VALUES('tok-both', 'both')",
    ).run();
    db.connection.prepare(
      "INSERT INTO otk_reader_committed(reader, token) VALUES('fixture-commit', 'tok-both')",
    ).run();

    const recovered: string[] = [];
    const second = new ReaderCommitCoordinator(
      db,
      providerDb,
      "fixture-commit",
    );
    const ids = second.reconcile((sessionID) => {
      recovered.push(sessionID);
      providerDb!.connection.prepare(
        "UPDATE cp SET dirty=1 WHERE session_id=?",
      ).run(sessionID);
    });
    assertEquals(ids, ["lost"]);
    assertEquals(recovered, ["lost"]);
    assertEquals(
      providerDb.connection.prepare(
        "SELECT session_id, dirty FROM cp ORDER BY session_id",
      ).all(),
      [
        { session_id: "both", dirty: 0 },
        { session_id: "lost", dirty: 1 },
        { session_id: "ok", dirty: 0 },
      ],
    );
  } finally {
    await db?.close();
    await providerDb?.close();
    await Deno.remove(root, { recursive: true });
  }
});
