// SPDX-License-Identifier: LGPL-3.0-only
import { deliveryContract } from "../../../tests/support/delivery-contract.ts";
import {
  classifyMissingPendingReceipt,
  classifyToolDeliveryCandidate,
  classifyWitnessOutcome,
  deliveryReceipt,
  nextScanCursor,
  receiptMessageID,
  scanDeliveries,
  scanPendingDeliveries,
} from "../delivery.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  decideDeliveryStep,
  DeliveryIndex,
  resolveScanIntent,
} from "../delivery-index.ts";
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

Deno.test("resolveScanIntent and decideDeliveryStep separate full, pending, tail, resume, and replay modes", () => {
  assertEquals(resolveScanIntent({}), "check");
  assertEquals(resolveScanIntent({ refresh: true }), "tail");
  assertEquals(resolveScanIntent({ full: true }), "full");
  assertEquals(resolveScanIntent({ refresh: true, full: true }), "full");
  assertEquals(resolveScanIntent({ intent: "tail", full: true }), "tail");

  const completeRow = {
    source: "s1",
    revision: 10,
    cursor: "[5,9007199254740991]",
    complete: 1,
  };
  const partialRow = { ...completeRow, complete: 0 };

  assertEquals(decideDeliveryStep(undefined, "s1", 10, {}), {
    mode: "full",
    cursor: "",
    reset: true,
    clearRows: false,
  });
  assertEquals(decideDeliveryStep(completeRow, "s2", 10, {}), {
    mode: "full",
    cursor: "",
    reset: true,
    clearRows: true,
  });
  assertEquals(
    decideDeliveryStep(completeRow, "s1", 10, { intent: "full" }, true),
    { mode: "full", cursor: "", reset: true, clearRows: false },
  );
  assertEquals(
    decideDeliveryStep(completeRow, "s1", 10, { intent: "tail" }, true),
    {
      mode: "pending_before_tail",
      cursor: "[5,9007199254740991]",
      reset: true,
      clearRows: false,
      pendingAfter: "",
    },
  );
  assertEquals(
    decideDeliveryStep(completeRow, "s1", 10, {
      after: "pending-tail:msg_2",
      intent: "tail",
    }),
    {
      mode: "pending_before_tail",
      cursor: "[5,9007199254740991]",
      reset: false,
      clearRows: false,
      pendingAfter: "msg_2",
    },
  );
  assertEquals(
    decideDeliveryStep(completeRow, "s1", 10, { after: "tail" }),
    {
      mode: "tail",
      cursor: "[5,9007199254740991]",
      reset: false,
      clearRows: false,
    },
  );
  assertEquals(
    decideDeliveryStep(completeRow, "s1", 11, { intent: "check" }, false),
    {
      mode: "tail",
      cursor: "[5,9007199254740991]",
      reset: true,
      clearRows: false,
    },
  );
  assertEquals(
    decideDeliveryStep(completeRow, "s1", 10, { intent: "check" }, true),
    {
      mode: "pending",
      cursor: "",
      reset: false,
      clearRows: false,
      pendingAfter: "",
    },
  );
  assertEquals(
    decideDeliveryStep(completeRow, "s1", 10, { after: "pending:msg_1" }),
    {
      mode: "pending",
      cursor: "",
      reset: false,
      clearRows: false,
      pendingAfter: "msg_1",
    },
  );
  assertEquals(
    decideDeliveryStep(partialRow, "s1", 11, { intent: "tail" }, true),
    {
      mode: "resume",
      cursor: "[5,9007199254740991]",
      reset: false,
      clearRows: false,
    },
  );
  assertEquals(
    decideDeliveryStep(completeRow, "s1", 10, { after: "scan" }),
    { mode: "replay", cursor: "", reset: false, clearRows: false },
  );
});

Deno.test("pure V2 delivery classifiers enforce tool lifecycle, witness outcome, missing pending, and open tail cursor", () => {
  assertEquals(receiptMessageID("msg_1:call_a"), "msg_1");
  assertEquals(receiptMessageID("msg_1"), "msg_1");

  const validTool = {
    type: "tool",
    id: "call_1",
    name: "subagent",
    time: { created: 10, completed: 30 },
    state: {
      status: "completed",
      content: [{ type: "text", text: "done" }],
      metadata: { sessionID: "child_1", status: "completed" },
    },
  };
  assertEquals(
    classifyToolDeliveryCandidate(validTool, "msg_1:call_1", 40).kind,
    "receipt",
  );
  // Terminal non-delivery states never leak pending rows.
  for (const status of ["completed", "error", "denied"]) {
    assertEquals(
      classifyToolDeliveryCandidate(
        {
          type: "tool",
          id: "call_2",
          name: "subagent",
          state: {
            status,
            metadata: { sessionID: "child_2", status: "running" },
          },
        },
        "msg_1:call_2",
        40,
      ),
      { kind: "non_delivery" },
    );
  }
  assertEquals(
    classifyToolDeliveryCandidate(
      { type: "tool", name: "subagent", state: { status: "completed" } },
      "msg_1:call_empty",
      40,
    ),
    { kind: "non_delivery" },
  );
  // Non-terminal tool states stay pending.
  for (const status of ["streaming", "pending", "running", undefined]) {
    assertEquals(
      classifyToolDeliveryCandidate(
        {
          type: "tool",
          name: "subagent",
          state: {
            ...(status ? { status } : {}),
            metadata: { sessionID: "child_3" },
          },
        },
        "msg_1:call_3",
        40,
      ),
      { kind: "pending", id: "opcv2-child_3", receipt: "msg_1:call_3" },
    );
  }
  assertEquals(
    classifyToolDeliveryCandidate(
      { type: "tool", name: "bash", state: { status: "running" } },
      "msg_1:bash",
      40,
    ),
    { kind: "non_delivery" },
  );

  // Witness outcomes: never silenced by revalidated, never misclassify missing witness.call part.
  assertEquals(
    classifyWitnessOutcome({ keysFound: 0, updatesFound: 0, pendingFound: 0 }),
    "missing",
  );
  assertEquals(
    classifyWitnessOutcome({ keysFound: 1, updatesFound: 1, pendingFound: 0 }),
    "joined",
  );
  assertEquals(
    classifyWitnessOutcome({ keysFound: 1, updatesFound: 0, pendingFound: 1 }),
    "pending",
  );
  assertEquals(
    classifyWitnessOutcome({
      keysFound: 1,
      updatesFound: 0,
      pendingFound: 0,
      hasCall: true,
      rowsFound: 0,
    }),
    "pending",
  );
  assertEquals(
    classifyWitnessOutcome({
      keysFound: 1,
      updatesFound: 0,
      pendingFound: 0,
      hasCall: true,
      rowsFound: 1,
    }),
    "non_delivery",
  );
  assertEquals(
    classifyWitnessOutcome({
      keysFound: 1,
      updatesFound: 0,
      pendingFound: 0,
      hasCall: false,
      rowsFound: 0,
    }),
    "non_delivery",
  );

  // Missing pending receipt classification.
  assertEquals(
    classifyMissingPendingReceipt("msg_a:call_1", undefined),
    "drop",
  );
  assertEquals(
    classifyMissingPendingReceipt("msg_a:call_1", { closed: true }),
    "drop",
  );
  assertEquals(
    classifyMissingPendingReceipt("msg_a:call_1", { closed: false }),
    "pending",
  );
  assertEquals(
    classifyMissingPendingReceipt("msg_syn", { closed: false }),
    "drop",
  );

  // Cursor calculation.
  assertEquals(
    nextScanCursor(5, false, "assistant", { seq: 4, ordinal: 1 }, 2, 2),
    "[4,1]",
  );
  assertEquals(
    nextScanCursor(5, true, "assistant", undefined, 10, 0),
    `[4,${Number.MAX_SAFE_INTEGER}]`,
  );
  assertEquals(
    nextScanCursor(5, true, "idle", undefined, 10, 0),
    `[5,${Number.MAX_SAFE_INTEGER}]`,
  );
});

Deno.test("V2 foreground in-place tool completion, inline+split dedup, open tail assistant cursor, and in-flight witness.call", () => {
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
      INSERT INTO session_v2 VALUES
        ('parent', NULL),
        ('child_fg', 'parent'),
        ('child_dup', 'parent'),
        ('child_tail', 'parent'),
        ('child_call', 'parent');
      INSERT INTO session_message VALUES
        ('idle_fg', 'child_fg', 1, 'idle', 25, '{"outcome":"succeeded"}'),
        ('idle_dup', 'child_dup', 1, 'idle', 25, '{"outcome":"succeeded"}'),
        ('idle_tail', 'child_tail', 1, 'idle', 25, '{"outcome":"succeeded"}'),
        ('idle_call', 'child_call', 1, 'idle', 25, '{"outcome":"succeeded"}');
    `);
    const parentID = "opcv2-parent";
    const index = new DeliveryIndex(digest, "opcv2_delivery", (r) => r(), 10);

    // 1. Running foreground tool + duplicate inline & split completed tool on seq 1 & 2, closed by idle at seq 3.
    const runningTool = {
      type: "tool",
      id: "call_fg",
      name: "subagent",
      time: { created: 10 },
      state: { status: "running", metadata: { sessionID: "child_fg" } },
    };
    const completedDupTool = {
      type: "tool",
      id: "call_dup",
      name: "subagent",
      time: { created: 10, completed: 30 },
      state: {
        status: "completed",
        content: [{ type: "text", text: "ok" }],
        metadata: { sessionID: "child_dup", status: "completed" },
      },
    };
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "msg_1",
      "parent",
      1,
      "assistant",
      10,
      JSON.stringify({ content: [runningTool] }),
    );
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "msg_2",
      "parent",
      2,
      "assistant",
      20,
      JSON.stringify({ content: [completedDupTool] }),
    );
    native.prepare("INSERT INTO session_part VALUES(?,?,?,?,?)").run(
      "parent",
      "msg_2",
      0,
      "tool",
      JSON.stringify(completedDupTool),
    );
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "msg_3",
      "parent",
      3,
      "idle",
      35,
      "{}",
    );

    const cursors: string[] = [];
    const stepAll = (revision: number, intent?: "check" | "tail" | "full") => {
      let after: string | undefined;
      const updates: string[] = [];
      do {
        const page = index.step(
          { parentID, after, ...(intent ? { intent } : {}) },
          "src",
          revision,
          (cursor) => {
            cursors.push(cursor);
            return scanDeliveries(native, parentID, cursor, 10);
          },
          (receipts) => scanPendingDeliveries(native, parentID, receipts),
        );
        assert(page.updates.length <= 10);
        updates.push(...page.updates.map((u) => u.id));
        after = page.after;
      } while (after !== undefined);
      return updates;
    };

    // Initial full scan deduplicates msg_2:call_dup to 1 update and persists msg_1:call_fg as pending.
    stepAll(1);
    assertEquals(index.facts(["opcv2-child_dup"]).length, 1);
    assertEquals(index.facts(["opcv2-child_fg"]), []);
    assertEquals(
      digest.prepare(
        "SELECT receipt FROM opcv2_delivery WHERE parent_id=? AND run_id IS NULL",
      ).all(parentID).map((r) => r.receipt),
      ["msg_1:call_fg"],
    );

    // Update msg_1:call_fg in-place after cursor already passed seq 3 -> joins in O(k) without rewinding to seq 0!
    native.prepare("UPDATE session_message SET data=? WHERE id='msg_1'").run(
      JSON.stringify({
        content: [{
          ...runningTool,
          time: { created: 10, completed: 30 },
          state: {
            status: "completed",
            content: [{ type: "text", text: "finished" }],
            metadata: { sessionID: "child_fg", status: "completed" },
          },
        }],
      }),
    );
    cursors.length = 0;
    stepAll(1, "check");
    assertEquals(
      cursors,
      [],
      "plain check resolves pending via O(k) without scanning messages",
    );
    assertEquals(index.facts(["opcv2-child_fg"]).length, 1);

    // 2. Open tail assistant message holds cursor at [upper - 1, MAX_SAFE_INTEGER].
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "msg_tail",
      "parent",
      4,
      "assistant",
      40,
      "{}",
    );
    stepAll(2, "tail");
    assertEquals(
      digest.prepare("SELECT cursor FROM opcv2_delivery_scan WHERE parent_id=?")
        .get(parentID)?.cursor,
      `[3,${Number.MAX_SAFE_INTEGER}]`,
    );
    // Split session_part lands later without SSE -> next tail scan sees seq 4 and joins child_tail!
    native.prepare("INSERT INTO session_part VALUES(?,?,?,?,?)").run(
      "parent",
      "msg_tail",
      0,
      "tool",
      JSON.stringify({
        type: "tool",
        id: "call_tail",
        name: "subagent",
        time: { created: 10, completed: 30 },
        state: {
          status: "completed",
          content: [{ type: "text", text: "tail ok" }],
          metadata: { sessionID: "child_tail", status: "completed" },
        },
      }),
    );
    stepAll(3, "tail");
    assertEquals(index.facts(["opcv2-child_tail"]).length, 1);
    // Idle at seq 5 lets cursor advance past seq 4 to seq 5.
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "msg_idle5",
      "parent",
      5,
      "idle",
      50,
      "{}",
    );
    stepAll(4, "tail");
    assertEquals(
      digest.prepare("SELECT cursor FROM opcv2_delivery_scan WHERE parent_id=?")
        .get(parentID)?.cursor,
      `[5,${Number.MAX_SAFE_INTEGER}]`,
    );

    // 3. In-flight witness.call while msg_call exists (open) before split session_part commits.
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "msg_call",
      "parent",
      6,
      "assistant",
      60,
      "{}",
    );
    const scanBefore = digest.prepare(
      "SELECT * FROM opcv2_delivery_scan WHERE parent_id=?",
    ).get(parentID);
    const witnessRes = index.record(
      parentID,
      "src",
      5,
      scanDeliveries(native, parentID, "", 1, {
        id: "msg_call",
        call: "call_9",
      }),
    );
    assertEquals(witnessRes.witnessOutcome, "pending");
    assertEquals(
      digest.prepare("SELECT * FROM opcv2_delivery_scan WHERE parent_id=?")
        .get(parentID),
      scanBefore,
    );
    // Rechecking while msg_call is still open keeps msg_call:call_9 pending (not dropped!).
    const stillOpen = scanPendingDeliveries(native, parentID, [
      "msg_call:call_9",
    ]);
    assertEquals(stillOpen.pending, [{ id: "", receipt: "msg_call:call_9" }]);
    assertEquals(stillOpen.dropped, undefined);
    // Once session_part commits, scanPendingDeliveries joins it.
    native.prepare("INSERT INTO session_part VALUES(?,?,?,?,?)").run(
      "parent",
      "msg_call",
      0,
      "tool",
      JSON.stringify({
        type: "tool",
        id: "call_9",
        name: "subagent",
        time: { created: 10, completed: 30 },
        state: {
          status: "completed",
          content: [{ type: "text", text: "committed" }],
          metadata: { sessionID: "child_call", status: "completed" },
        },
      }),
    );
    const joinedCall = scanPendingDeliveries(native, parentID, [
      "msg_call:call_9",
    ]);
    assertEquals(joinedCall.updates.map((u) => u.id), ["opcv2-child_call"]);
    // Another ghost pending call on msg_call stays pending while open, then drops once a turn-anchor or idle closes msg_call.
    assertEquals(
      scanPendingDeliveries(native, parentID, ["msg_call:ghost"]).pending,
      [{ id: "", receipt: "msg_call:ghost" }],
    );
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "msg_next_user",
      "parent",
      7,
      "user",
      70,
      "{}",
    );
    assertEquals(
      scanPendingDeliveries(native, parentID, ["msg_call:ghost"]).dropped,
      ["msg_call:ghost"],
    );
  } finally {
    native.close();
    digest.close();
  }
});

Deno.test("V2 DeliveryIndex step enforces <= limit budget across pending-tail, resume->pending, enqueued pending witness, and 1-page revert cleanup", () => {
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
      CREATE TABLE event(id TEXT PRIMARY KEY, aggregate_id TEXT, seq INTEGER, type TEXT, created INTEGER, data TEXT);
      INSERT INTO session_v2 VALUES
        ('parent', NULL),
        ('c1', 'parent'), ('c2', 'parent'), ('c3', 'parent'),
        ('c4', 'parent'), ('c5', 'parent'), ('c_enq', 'parent');
    `);
    const parentID = "opcv2-parent";
    const index = new DeliveryIndex(digest, "opcv2_delivery", (r) => r(), 2);

    // Seed 3 unjoined synthetic receipts + 1 idle on parent (seq 1..4).
    for (const [seq, cid] of [[1, "c1"], [2, "c2"], [3, "c3"]] as const) {
      native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
        `r_${cid}`,
        "parent",
        seq,
        "synthetic",
        40,
        JSON.stringify({
          metadata: { source: "subagent", childID: cid, state: "completed" },
        }),
      );
    }
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "p_idle",
      "parent",
      4,
      "idle",
      45,
      "{}",
    );

    // Initial multi-page scan (limit=2): records r_c1, r_c2, r_c3 as pending (run_id IS NULL) without looping.
    let after: string | undefined;
    let steps = 0;
    do {
      const page = index.step(
        { parentID, after },
        "src",
        1,
        (cursor) => scanDeliveries(native, parentID, cursor, 2),
        (receipts) => scanPendingDeliveries(native, parentID, receipts),
      );
      assert(page.updates.length <= 2);
      after = page.after;
      steps++;
      assert(steps < 20, "resume -> pending transition must not loop");
    } while (after !== undefined);
    assertEquals(
      digest.prepare(
        "SELECT count(*) AS n FROM opcv2_delivery WHERE parent_id=? AND run_id IS NULL",
      ).get(parentID)?.n,
      3,
    );

    // Now children c1..c5 all complete and c4, c5 receipts land at tail (seq 5..6).
    for (const cid of ["c1", "c2", "c3", "c4", "c5"]) {
      native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
        `idle_${cid}`,
        cid,
        1,
        "idle",
        30,
        '{"outcome":"succeeded"}',
      );
    }
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "r_c4",
      "parent",
      5,
      "synthetic",
      50,
      '{"metadata":{"source":"subagent","childID":"c4","state":"completed"}}',
    );
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "r_c5",
      "parent",
      6,
      "synthetic",
      55,
      '{"metadata":{"source":"subagent","childID":"c5","state":"completed"}}',
    );

    // Tail refresh must process pending in <=2 batches ("pending-tail:...") BEFORE "tail", never exceeding limit=2!
    const traceAfters: (string | undefined)[] = [];
    after = undefined;
    do {
      const page = index.step(
        { parentID, after, intent: "tail" },
        "src",
        2,
        (cursor) => scanDeliveries(native, parentID, cursor, 2),
        (receipts) => scanPendingDeliveries(native, parentID, receipts),
      );
      assert(
        page.updates.length <= 2,
        `step returned ${page.updates.length} > limit 2`,
      );
      traceAfters.push(page.after);
      after = page.after;
    } while (after !== undefined);
    assert(
      traceAfters.some((a) => a?.startsWith("pending-tail:")),
      "pending batch > limit must paginate with pending-tail: prefix",
    );
    assert(
      traceAfters.includes("tail"),
      "must transition to tail after pending",
    );
    assertEquals(
      index.facts(["opcv2-c1", "opcv2-c2", "opcv2-c3", "opcv2-c4", "opcv2-c5"])
        .length,
      5,
    );

    // Enqueued revalidation does not silence witnessOutcome: "pending".
    native.prepare("INSERT INTO event VALUES(?,?,?,?,?,?)").run(
      "ev_enq",
      "parent",
      7,
      "session.inbox.enqueued.1",
      60,
      '{"inboxID":"r_enq"}',
    );
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "r_enq",
      "parent",
      8,
      "synthetic",
      70,
      '{"metadata":{"source":"subagent","childID":"c_enq","state":"completed"}}',
    );
    const enqWitness = index.record(
      parentID,
      "src",
      3,
      scanDeliveries(native, parentID, "", 1, { id: "r_enq" }),
    );
    assertEquals(enqWitness.witnessOutcome, "pending");
    // Once child idle lands at t=55 <= enqueued 60, plain "check" joins it in O(k).
    native.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
      "idle_enq",
      "c_enq",
      1,
      "idle",
      55,
      '{"outcome":"succeeded"}',
    );
    after = undefined;
    do {
      const page = index.step(
        { parentID, after, intent: "check" },
        "src",
        2,
        () => {
          throw new Error("plain check with pending row must not scan seq");
        },
        (receipts) => scanPendingDeliveries(native, parentID, receipts),
      );
      after = page.after;
    } while (after !== undefined);
    assertEquals(index.facts(["opcv2-c_enq"]).length, 1);

    // 1-page revert scan (intent: "full", clearRows: false) cleans stale pending rows from reverted messages immediately!
    const largeIndex = new DeliveryIndex(
      digest,
      "opcv2_delivery",
      (r) => r(),
      50,
    );
    digest.prepare(
      "INSERT INTO opcv2_delivery(parent_id,receipt,child_id,terminal,run_id) VALUES(?,?,?,0,NULL)",
    ).run(parentID, "r_reverted_ghost", "opcv2-c1");
    after = undefined;
    const revertAfters: (string | undefined)[] = [];
    do {
      const page = largeIndex.step(
        { parentID, after, intent: "full" },
        "src",
        4,
        (cursor) => scanDeliveries(native, parentID, cursor, 50),
        (receipts) => scanPendingDeliveries(native, parentID, receipts),
      );
      revertAfters.push(page.after);
      after = page.after;
    } while (after !== undefined);
    assert(
      revertAfters.includes("pending:"),
      "1-page revert scan with pre-existing pending rows must transition through pending:",
    );
    assertEquals(
      digest.prepare(
        "SELECT count(*) AS n FROM opcv2_delivery WHERE parent_id=? AND receipt='r_reverted_ghost'",
      ).get(parentID)?.n,
      0,
    );
  } finally {
    native.close();
    digest.close();
  }
});
