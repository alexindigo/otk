// SPDX-License-Identifier: LGPL-3.0-only
import { deliveryContract } from "../../../tests/support/delivery-contract.ts";
import { deliveryReceipt, scanDeliveries } from "../delivery.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { DeliveryIndex } from "../delivery-index.ts";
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
