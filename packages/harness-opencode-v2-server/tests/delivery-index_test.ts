// SPDX-License-Identifier: LGPL-3.0-only
import { deliveryContract } from "../../../tests/support/delivery-contract.ts";
import {
  deliveryReceipt,
  scanDeliveries,
  witnessNeedsRefresh,
} from "../delivery.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { decideDeliveryStep, DeliveryIndex } from "../delivery-index.ts";
deliveryContract(
  2,
  scanDeliveries,
  opencodeV2DigestMigrations,
  deliveryReceipt,
  DeliveryIndex,
);

Deno.test("a delayed synthetic promotion cannot cover a successor execution", () => {
  const db = new DatabaseSync(":memory:");
  const digest = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE event(id TEXT PRIMARY KEY, aggregate_id TEXT, seq INTEGER, type TEXT, created INTEGER, data TEXT);
      INSERT INTO session_v2 VALUES ('parent',NULL),('child','parent');
      INSERT INTO session_message VALUES
        ('run-1','child',2,'idle',20,'{"outcome":"succeeded"}'),
        ('work-2','child',5,'assistant',29,'{}'),
        ('run-2','child',6,'idle',30,'{"outcome":"succeeded"}'),
        ('receipt-1','parent',5,'synthetic',40,'{"metadata":{"source":"subagent","childID":"child","state":"completed"}}');
      INSERT INTO event VALUES ('enqueue-1','parent',3,'session.inbox.enqueued.1',21,'{"inboxID":"receipt-1"}');`);
    const parentID = "opcv2-parent", childID = "opcv2-child";
    const expected = [{
      id: "opcv2-child",
      delivered: {
        parentID,
        receipt: "receipt-1",
        terminal: 20,
        runID: "run-1",
      },
    }];
    assertEquals(scanDeliveries(db, parentID, "", 10).updates, expected);
    const migrations = opencodeV2DigestMigrations.migrations;
    for (
      const { sql } of migrations.filter((migration) => migration.version < 8)
    ) {
      digest.exec(Deno.readTextFileSync(sql));
    }
    digest.prepare(
      "INSERT INTO opcv2_delivery_scan(parent_id,source,revision,cursor,complete) VALUES(?,?,?, ?,1)",
    )
      .run(parentID, "source", 1, "[5,9007199254740991]");
    digest.prepare(
      "INSERT INTO opcv2_delivery(parent_id,receipt,child_id,terminal,run_id) VALUES(?,?,?,?,?)",
    )
      .run(parentID, "receipt-1", childID, 30, "run-2");
    digest.exec(
      Deno.readTextFileSync(
        migrations.find((migration) => migration.version === 8)!.sql,
      ),
    );
    const index = new DeliveryIndex(
      digest,
      "opcv2_delivery",
      (run) => run(),
      10,
    );
    index.step(
      { parentID },
      "source",
      1,
      (cursor) => scanDeliveries(db, parentID, cursor, 10),
    );
    assertEquals(index.facts([childID]), expected);
    assertEquals(
      index.facts([childID], { [childID]: { parentID, runID: "run-2" } }),
      [],
    );
    // Stronger evidence can disprove the old join without proving a new one.
    db.exec(`INSERT INTO session_message VALUES
      ('work-same-clock','child',3,'assistant',20,'{}'),
      ('same-clock','child',4,'idle',20,'{"outcome":"failed"}');`);
    digest.exec("UPDATE opcv2_delivery_scan SET cursor='',complete=0");
    const ambiguous = index.step(
      { parentID },
      "source",
      1,
      (cursor) => scanDeliveries(db, parentID, cursor, 10),
    );
    assertEquals(ambiguous.invalidated, [childID]);
    assertEquals(index.facts([childID]), []);
    assertEquals(
      digest.prepare("SELECT receipt FROM opcv2_delivery").get()?.receipt,
      "receipt-1",
    );
  } finally {
    db.close();
    digest.close();
  }
});

Deno.test("V2 receipt coverage advances across changing parent revisions and sidecar restart", () => {
  const native = new DatabaseSync(":memory:");
  const digest = new DatabaseSync(":memory:");
  try {
    for (const migration of opencodeV2DigestMigrations.migrations) {
      digest.exec(Deno.readTextFileSync(migration.sql));
    }
    native.exec(`CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, data TEXT);
      CREATE UNIQUE INDEX message_seq ON session_message(session_id, seq);
      CREATE TABLE session_part(session_id TEXT,message_id TEXT,ordinal INTEGER,type TEXT,data TEXT);
      INSERT INTO session_v2 VALUES ('parent',NULL),('child','parent');`);
    const write = native.prepare(
      "INSERT INTO session_message VALUES (?,?,?,?,?,?)",
    );
    const message = (
      session: string,
      seq: number,
      type: string,
      at: number,
      data: unknown,
    ) =>
      write.run(
        `${session}-${seq}`,
        session,
        seq,
        type,
        at,
        JSON.stringify(data),
      );
    for (let seq = 1; seq <= 12; seq++) {
      message("parent", seq, "assistant", seq, {});
    }
    message("child", 1, "idle", 20, { outcome: "succeeded" });
    const report = (seq: number, at: number) =>
      message(
        "parent",
        seq,
        "synthetic",
        at,
        {
          metadata: {
            source: "subagent",
            childID: "child",
            state: "completed",
          },
        },
      );
    const parentID = "opcv2-parent", childID = "opcv2-child";
    let after: string | undefined;
    const step = (revision: number) => {
      // Recreate the worker adapter for each page to exercise durable progress.
      const index = new DeliveryIndex(
        digest,
        "opcv2_delivery",
        (run) => run(),
        4,
      );
      const page = index.step(
        { parentID, after },
        "source",
        revision,
        (cursor) => scanDeliveries(native, parentID, cursor, 4),
      );
      after = page.after;
      return { page, index };
    };
    assertEquals(step(100).page.updates, []);
    report(13, 21);
    write.run("child-work-2", "child", 2, "assistant", 25, "{}");
    write.run(
      "child-2",
      "child",
      3,
      "idle",
      30,
      JSON.stringify({ outcome: "succeeded" }),
    );
    report(14, 31);
    write.run("child-work-3", "child", 4, "assistant", 35, "{}");
    write.run(
      "child-3",
      "child",
      5,
      "idle",
      40,
      JSON.stringify({ outcome: "succeeded" }),
    );
    report(15, 41);
    let found = false;
    let completed = false;
    for (let revision = 101; revision <= 106; revision++) {
      const { index, page } = step(revision);
      assert(page.updates.length <= 4);
      found ||= index.facts([childID]).some(({ delivered }) =>
        delivered.receipt === "parent-15" && delivered.terminal === 40
      );
      if (found) {
        assertEquals<unknown>(index.facts([childID])[0].delivered, {
          parentID,
          receipt: "parent-15",
          terminal: 40,
          runID: "child-3",
        });
      }
      if (!after) {
        completed = true;
        break;
      }
    }
    assert(found, "a mutable parent revision cannot rewind a credited page");
    assert(completed, "a mutable revision cannot prevent the final replay");
  } finally {
    native.close();
    digest.close();
  }
});

Deno.test("V2 delivery scan ignores trailing empty idle when receipt lands between or after the two idles", () => {
  const native = new DatabaseSync(":memory:");
  try {
    native.exec(`
      CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, data TEXT);
      CREATE INDEX session_message_session_seq_idx ON session_message(session_id,seq);
      INSERT INTO session_v2 VALUES
        ('parent',NULL),
        ('child_between','parent'),
        ('child_after','parent'),
        ('child_followup','parent');
      INSERT INTO session_message VALUES
        ('b_a1','child_between',1,'assistant',150,'{}'),
        ('b_fail','child_between',2,'idle',200,'{"outcome":"failed"}'),
        ('b_empty','child_between',3,'idle',250,'{"outcome":"succeeded"}'),
        ('a_a1','child_after',1,'assistant',150,'{}'),
        ('a_fail','child_after',2,'idle',200,'{"outcome":"failed"}'),
        ('a_empty','child_after',3,'idle',250,'{"outcome":"succeeded"}'),
        ('f_a1','child_followup',1,'assistant',150,'{}'),
        ('f_fail','child_followup',2,'idle',200,'{"outcome":"failed"}'),
        ('f_empty','child_followup',3,'idle',250,'{"outcome":"succeeded"}'),
        ('f_a2','child_followup',4,'assistant',350,'{}'),
        ('f_real2','child_followup',5,'idle',400,'{"outcome":"succeeded"}'),
        ('r_between','parent',1,'synthetic',220,'{"metadata":{"source":"subagent","childID":"child_between","state":"error"}}'),
        ('r_after','parent',2,'synthetic',300,'{"metadata":{"source":"subagent","childID":"child_after","state":"error"}}'),
        ('r_followup','parent',3,'synthetic',450,'{"metadata":{"source":"subagent","childID":"child_followup","state":"completed"}}');
    `);
    const parentID = "opcv2-parent";
    assertEquals(scanDeliveries(native, parentID, "", 10).updates, [
      {
        id: "opcv2-child_between",
        delivered: {
          parentID,
          receipt: "r_between",
          terminal: 200,
          runID: "b_fail",
        },
      },
      {
        id: "opcv2-child_after",
        delivered: {
          parentID,
          receipt: "r_after",
          terminal: 200,
          runID: "a_fail",
        },
      },
      {
        id: "opcv2-child_followup",
        delivered: {
          parentID,
          receipt: "r_followup",
          terminal: 400,
          runID: "f_real2",
        },
      },
    ]);
    const digest = new DatabaseSync(":memory:");
    try {
      const migrations = opencodeV2DigestMigrations.migrations;
      for (
        const { sql } of migrations.filter((migration) =>
          migration.version < 11
        )
      ) {
        digest.exec(Deno.readTextFileSync(sql));
      }
      digest.prepare(
        "INSERT INTO opcv2_delivery_scan(parent_id,source,revision,cursor,complete) VALUES(?,?,?,?,1)",
      ).run(parentID, "source", 1, "[3,9007199254740991]");
      digest.prepare(
        "INSERT INTO opcv2_delivery(parent_id,receipt,child_id,terminal,run_id) VALUES(?,?,?,?,?)",
      ).run(parentID, "r_after", "opcv2-child_after", 250, "a_empty");
      digest.exec(
        Deno.readTextFileSync(
          migrations.find((migration) => migration.version === 11)!.sql,
        ),
      );
      assertEquals(
        digest.prepare("SELECT count(*) AS n FROM opcv2_delivery").get()?.n,
        0,
      );
      assertEquals(
        digest.prepare("SELECT count(*) AS n FROM opcv2_delivery_scan").get()
          ?.n,
        0,
      );
      const index = new DeliveryIndex(
        digest,
        "opcv2_delivery",
        (run) => run(),
        10,
      );
      index.step(
        { parentID },
        "source",
        1,
        (cursor) => scanDeliveries(native, parentID, cursor, 10),
      );
      assertEquals(index.facts(["opcv2-child_after"]), [{
        id: "opcv2-child_after",
        delivered: {
          parentID,
          receipt: "r_after",
          terminal: 200,
          runID: "a_fail",
        },
      }]);
    } finally {
      digest.close();
    }
  } finally {
    native.close();
  }
});

Deno.test("decideDeliveryStep advances completed scans incrementally and reserves full resets for unindexed, source change, or explicit full", () => {
  const completed = {
    source: "src-1",
    revision: 10,
    cursor: "[200,9007199254740991]",
    complete: 1,
  };
  const inProgress = {
    source: "src-1",
    revision: 10,
    cursor: "[64,9007199254740991]",
    complete: 0,
  };
  assertEquals(decideDeliveryStep(undefined, "src-1", 10, {}), {
    mode: "full",
    cursor: "",
    reset: true,
    clearRows: false,
  });
  assertEquals(decideDeliveryStep(completed, "src-2", 10, {}), {
    mode: "full",
    cursor: "",
    reset: true,
    clearRows: true,
  });
  assertEquals(
    decideDeliveryStep(completed, "src-1", 10, { refresh: true, full: true }),
    {
      mode: "full",
      cursor: "",
      reset: true,
      clearRows: false,
    },
  );
  assertEquals(
    decideDeliveryStep(inProgress, "src-1", 11, { refresh: true }),
    {
      mode: "resume",
      cursor: "[64,9007199254740991]",
      reset: false,
      clearRows: false,
    },
  );
  assertEquals(decideDeliveryStep(completed, "src-1", 11, {}), {
    mode: "tail",
    cursor: "[200,9007199254740991]",
    reset: true,
    clearRows: false,
  });
  assertEquals(decideDeliveryStep(completed, "src-1", 10, { refresh: true }), {
    mode: "tail",
    cursor: "[200,9007199254740991]",
    reset: true,
    clearRows: false,
  });
  assertEquals(decideDeliveryStep(completed, "src-1", 10, {}), {
    mode: "replay",
    cursor: "",
    reset: false,
    clearRows: false,
  });
  assertEquals(
    decideDeliveryStep(completed, "src-1", 11, {
      after: "scan",
      refresh: true,
      full: true,
    }),
    {
      mode: "replay",
      cursor: "",
      reset: false,
      clearRows: false,
    },
  );
});

Deno.test("completed parent with 200+ messages scans only the new tail page on revision change or refresh, and resets to seq 0 on full: true", () => {
  const native = new DatabaseSync(":memory:");
  const digest = new DatabaseSync(":memory:");
  try {
    for (const migration of opencodeV2DigestMigrations.migrations) {
      digest.exec(Deno.readTextFileSync(migration.sql));
    }
    native.exec(`
      CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, data TEXT);
      CREATE UNIQUE INDEX message_seq ON session_message(session_id, seq);
      CREATE TABLE session_part(session_id TEXT, message_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
      INSERT INTO session_v2 VALUES ('parent',NULL),('child_old','parent'),('child_new','parent');
      INSERT INTO session_message VALUES
        ('idle_old','child_old',1,'idle',100,'{"outcome":"succeeded"}'),
        ('idle_new','child_new',1,'idle',300,'{"outcome":"succeeded"}');
    `);
    const insert = native.prepare(
      "INSERT INTO session_message VALUES (?,?,?,?,?,?)",
    );
    insert.run(
      "receipt_old",
      "parent",
      1,
      "synthetic",
      110,
      JSON.stringify({
        metadata: {
          source: "subagent",
          childID: "child_old",
          state: "completed",
        },
      }),
    );
    for (let seq = 2; seq <= 205; seq++) {
      insert.run(`msg_${seq}`, "parent", seq, "assistant", 110 + seq, "{}");
    }
    const parentID = "opcv2-parent";
    const index = new DeliveryIndex(
      digest,
      "opcv2_delivery",
      (run) => run(),
      16,
    );
    // Initial full backfill reaches complete=1 at seq=205.
    let after: string | undefined;
    do {
      const page = index.step(
        { parentID, after },
        "source-1",
        1,
        (cursor) => scanDeliveries(native, parentID, cursor, 16),
      );
      after = page.after;
    } while (after !== undefined);
    const saved = digest.prepare(
      "SELECT cursor, complete FROM opcv2_delivery_scan WHERE parent_id=?",
    ).get(parentID);
    assertEquals(saved, { cursor: "[205,9007199254740991]", complete: 1 });

    // Append 1 new delivery receipt at seq=206.
    insert.run(
      "receipt_new",
      "parent",
      206,
      "synthetic",
      320,
      JSON.stringify({
        metadata: {
          source: "subagent",
          childID: "child_new",
          state: "completed",
        },
      }),
    );

    const cursorsOnRevision: string[] = [];
    const tailPage = index.step(
      { parentID },
      "source-1",
      2,
      (cursor) => {
        cursorsOnRevision.push(cursor);
        return scanDeliveries(native, parentID, cursor, 16);
      },
    );
    assertEquals(cursorsOnRevision, ["[205,9007199254740991]"]);
    assertEquals(tailPage.reset, true);
    assertEquals(tailPage.updates.map((u) => u.id), ["opcv2-child_new"]);
    assertEquals(
      digest.prepare(
        "SELECT cursor, complete FROM opcv2_delivery_scan WHERE parent_id=?",
      ).get(parentID),
      { cursor: "[206,9007199254740991]", complete: 1 },
    );

    // Ordinary refresh: true also scans only from the saved tail cursor.
    const cursorsOnRefresh: string[] = [];
    const refreshPage = index.step(
      { parentID, refresh: true },
      "source-1",
      2,
      (cursor) => {
        cursorsOnRefresh.push(cursor);
        return scanDeliveries(native, parentID, cursor, 16);
      },
    );
    assertEquals(cursorsOnRefresh, ["[206,9007199254740991]"]);
    assertEquals(refreshPage.updates, []);

    // Explicit full: true (revert) resets cursor to "" without wiping existing rows.
    const cursorsOnFull: string[] = [];
    const fullPage = index.step(
      { parentID, refresh: true, full: true },
      "source-1",
      3,
      (cursor) => {
        cursorsOnFull.push(cursor);
        return scanDeliveries(native, parentID, cursor, 16);
      },
    );
    assertEquals(cursorsOnFull, [""]);
    assertEquals(fullPage.reset, true);
    assertEquals(
      index.facts(["opcv2-child_old", "opcv2-child_new"]).length,
      2,
    );
  } finally {
    native.close();
    digest.close();
  }
});

Deno.test("witnessNeedsRefresh and scanDeliveries distinguish non-subagent user messages from inconclusive witnesses", () => {
  assertEquals(
    witnessNeedsRefresh({
      keysFound: 0,
      receiptsFound: 0,
      updatesFound: 0,
      revalidatedFound: 0,
    }),
    true,
  );
  assertEquals(
    witnessNeedsRefresh({
      keysFound: 1,
      receiptsFound: 0,
      updatesFound: 0,
      revalidatedFound: 0,
    }),
    false,
  );
  assertEquals(
    witnessNeedsRefresh({
      keysFound: 1,
      receiptsFound: 1,
      updatesFound: 0,
      revalidatedFound: 0,
    }),
    true,
  );
  assertEquals(
    witnessNeedsRefresh({
      keysFound: 1,
      receiptsFound: 1,
      updatesFound: 1,
      revalidatedFound: 0,
    }),
    false,
  );
  assertEquals(
    witnessNeedsRefresh({
      keysFound: 1,
      receiptsFound: 1,
      updatesFound: 0,
      revalidatedFound: 1,
    }),
    false,
  );

  const native = new DatabaseSync(":memory:");
  const digest = new DatabaseSync(":memory:");
  try {
    for (const migration of opencodeV2DigestMigrations.migrations) {
      digest.exec(Deno.readTextFileSync(migration.sql));
    }
    native.exec(`
      CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE session_part(session_id TEXT, message_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
      INSERT INTO session_v2 VALUES ('parent',NULL),('child_pending','parent'),('child_ready','parent');
      INSERT INTO session_message VALUES
        ('msg_user','parent',1,'user',100,'{"content":[{"type":"text","text":"hello"}]}'),
        ('msg_pending','parent',2,'synthetic',200,'{"metadata":{"source":"subagent","childID":"child_pending","state":"completed"}}'),
        ('idle_ready','child_ready',1,'idle',250,'{"outcome":"succeeded"}'),
        ('msg_ready','parent',3,'synthetic',300,'{"metadata":{"source":"subagent","childID":"child_ready","state":"completed"}}');
    `);
    const parentID = "opcv2-parent";
    const index = new DeliveryIndex(
      digest,
      "opcv2_delivery",
      (run) => run(),
      10,
    );

    const userScan = scanDeliveries(native, parentID, "", 1, {
      id: "msg_user",
    });
    assertEquals(userScan.updates, []);
    assertEquals(userScan.unmatched, undefined);
    assertEquals(
      index.record(parentID, "src", 1, userScan).unmatched,
      undefined,
    );

    const missingScan = scanDeliveries(native, parentID, "", 1, {
      id: "msg_missing",
    });
    assertEquals(missingScan.updates, []);
    assertEquals(missingScan.unmatched, true);
    assertEquals(index.record(parentID, "src", 1, missingScan).unmatched, true);

    const pendingScan = scanDeliveries(native, parentID, "", 1, {
      id: "msg_pending",
    });
    assertEquals(pendingScan.updates, []);
    assertEquals(pendingScan.unmatched, true);
    assertEquals(index.record(parentID, "src", 1, pendingScan).unmatched, true);

    const readyScan = scanDeliveries(native, parentID, "", 1, {
      id: "msg_ready",
    });
    assertEquals(readyScan.updates.map((u) => u.id), ["opcv2-child_ready"]);
    assertEquals(readyScan.unmatched, undefined);
    assertEquals(
      index.record(parentID, "src", 1, readyScan).unmatched,
      undefined,
    );
  } finally {
    native.close();
    digest.close();
  }
});
