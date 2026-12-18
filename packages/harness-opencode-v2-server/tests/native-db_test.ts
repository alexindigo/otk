// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  hasIndexPrefix,
  idleMessagePredicateSql,
  isQualifyingIdleMessage,
  projectSeedsPageSql,
  qualifyingIdlePredicateSql,
  shellRootCandidateSql,
  V2NativeDb,
} from "../native-db.ts";
import type { SessionID } from "@otk/contract";
import { sessionIdentity } from "../../../core/reports/hosted-reads.ts";
import { metadata } from "../metadata.ts";

Deno.test("V2 saved worktree inventory is bounded, project-scoped and schema-tolerant", () => {
  const root = Deno.makeTempDirSync({ prefix: "v2-worktrees-" }),
    file = root + "/native.db";
  const writer = new DatabaseSync(file);
  try {
    writer.exec(
      "CREATE TABLE project(id TEXT,worktree TEXT); CREATE TABLE session_v2(id TEXT,project_id TEXT,directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER); CREATE TABLE worktree(project_id TEXT,directory TEXT,strategy TEXT); INSERT INTO worktree VALUES('p','/a','git'),('p','/b',NULL),('p','/c','git'),('foreign','/d','git')",
    );
    const db = new V2NativeDb(file);
    try {
      assertEquals(db.worktrees("p", "", 2), [{
        directory: "/a",
        strategy: "git",
      }, { directory: "/b" }]);
      assertEquals(db.worktrees("p", "/b", 2), [{
        directory: "/c",
        strategy: "git",
      }]);
      assertEquals(db.worktrees("absent", "", 2), []);
    } finally {
      db.close();
    }
  } finally {
    writer.close();
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("V2 scalar DB proves projects, groups population and reads keyed ancestry without body tables", () => {
  const root = Deno.makeTempDirSync({ prefix: "v2-scalar-" }),
    file = root + "/native.db";
  const writer = new DatabaseSync(file);
  try {
    writer.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE project(id TEXT PRIMARY KEY,worktree TEXT);INSERT INTO project VALUES('p','/repo'); CREATE TABLE session_v2(id TEXT PRIMARY KEY,project_id TEXT,directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER,title TEXT,time_archived INTEGER); CREATE TABLE session(id TEXT PRIMARY KEY,directory TEXT,time_created INTEGER)",
    );
    const insert = writer.prepare(
      "INSERT INTO session_v2 VALUES(?,'p',?,?,?,?,?,NULL)",
    );
    for (let i = 0; i < 43; i++) {
      insert.run(
        `ses_${String(i).padStart(3, "0")}`,
        "/repo",
        null,
        1,
        100,
        "Root " + i,
      );
    }
    insert.run("ses_child", "/repo/tree", "ses_000", 1, 101, null);
    writer.exec(
      "INSERT INTO session VALUES('ses_000','/repo',1),('ses_001','/wrong',1)",
    );
    const reads: string[] = [],
      db = new V2NativeDb(file, (op) => reads.push(op));
    try {
      assertEquals(db.prove([{ id: "p", canonical: "/repo" }]), true);
      assertEquals(db.worktrees("p", "", 2), undefined);
      assertEquals(db.prove([{ id: "p", canonical: "/wrong" }]), false);
      assertEquals(
        db.projects("", 20).map((p) => [p.directory, p.sessionCount]),
        [["/repo", 43], ["/repo/tree", 1]],
      );
      const page = db.list(
        { directory: "/repo", parentID: null },
        undefined,
        20,
      );
      const second = db.list({ directory: "/repo", parentID: null }, {
        updated: page.at(-1)!.timeUpdated,
        id: page.at(-1)!.id.slice(6),
      }, 20);
      assertEquals(new Set([...page, ...second].map((row) => row.id)).size, 40);
      assertEquals(page[0].id, "opcv2-ses_042");
      assertEquals(
        db.identities([
          "opcv2-ses_child",
          "opcv2-ses_child",
          "opcv2-ses_absent",
        ] as SessionID[]).map(sessionIdentity),
        [{
          id: "opcv2-ses_child",
          directory: "/repo/tree",
          parentID: "opcv2-ses_000",
        }],
      );
      assertEquals(db.lookup(["opcv2-ses_child"])[0].title, "Untitled session");
      assertEquals(db.facts(["opcv2-ses_child"]), [{
        id: "ses_child",
        activity: 1,
        projectID: "p",
        location: { directory: "/repo/tree" },
        parentID: "ses_000",
        time: { created: 1, updated: 101 },
      }]);
      assertEquals(Object.hasOwn(page[0], "agent"), false);
      assertEquals(db.upgrade(["ses_000", "ses_001", "ses_absent"]), [
        "ses_000",
      ]);
      assertThrows(() => db.db.prepare("DELETE FROM session_v2").run());
      assertEquals(reads.some((op) => /message|part|header/.test(op)), false);
    } finally {
      db.close();
    }
  } finally {
    writer.close();
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("V2 DB and live metadata project the native session agent, not a default", () => {
  const root = Deno.makeTempDirSync({ prefix: "v2-session-agent-" });
  const file = root + "/native.db";
  const writer = new DatabaseSync(file);
  try {
    writer.exec(
      `CREATE TABLE project(id TEXT,worktree TEXT);
       CREATE TABLE session_v2(id TEXT,project_id TEXT,directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER,agent TEXT);
       INSERT INTO session_v2 VALUES('ses_helper','p','/repo',NULL,1,1,'junior'),('ses_unknown','p','/repo',NULL,1,1,NULL)`,
    );
    const db = new V2NativeDb(file);
    try {
      const ids = ["opcv2-ses_helper", "opcv2-ses_unknown"];
      for (const rows of [db.lookup(ids), db.facts(ids).map(metadata)]) {
        assertEquals(Reflect.get(rows[0], "agent"), "junior");
        assertEquals(Object.hasOwn(rows[1], "agent"), false);
      }
      const withAgent = { ...db.facts(ids)[1], agent: "explore" };
      assertEquals(Reflect.get(metadata(withAgent), "agent"), "explore");
    } finally {
      db.close();
    }
  } finally {
    writer.close();
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("V2 scalar DB tolerates optional columns but rejects missing routing authority", () => {
  const root = Deno.makeTempDirSync({ prefix: "v2-schema-" }),
    file = root + "/native.db";
  const writer = new DatabaseSync(file);
  try {
    writer.exec(
      "CREATE TABLE project(id TEXT,worktree TEXT); CREATE TABLE session_v2(id TEXT,project_id TEXT,directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER); INSERT INTO session_v2 VALUES('ses_min','p','/repo',NULL,1,2)",
    );
    const db = new V2NativeDb(file);
    try {
      assertEquals(db.lookup(["opcv2-ses_min"])[0].title, "Untitled session");
      assertEquals(db.lookup(["opcv2-ses_min"])[0].archived, false);
    } finally {
      db.close();
    }
    writer.exec(
      "ALTER TABLE session_v2 RENAME TO old_sessions; CREATE TABLE session_v2(id TEXT)",
    );
    assertThrows(
      () => new V2NativeDb(file),
      Error,
      "Incompatible native session_v2 schema",
    );
  } finally {
    writer.close();
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("V2 historical terminal metadata retains the native quota cause and recovery without a transcript", () => {
  const root = Deno.makeTempDirSync({ prefix: "v2-terminal-failure-" }),
    file = root + "/native.db";
  const writer = new DatabaseSync(file);
  try {
    writer.exec(
      "CREATE TABLE project(id TEXT,worktree TEXT); CREATE TABLE session_v2(id TEXT,project_id TEXT,directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER,title TEXT,time_idle INTEGER,idle_outcome TEXT); CREATE TABLE session_message(session_id TEXT,seq INTEGER,type TEXT,time_created INTEGER,data TEXT); INSERT INTO session_v2 VALUES('ses_failed','p','/repo',NULL,1,100,'Failed session',100,'failed')",
    );
    writer.prepare(
      "INSERT INTO session_message VALUES('ses_failed',1,'idle',100,?)",
    ).run(JSON.stringify({
      outcome: "failed",
      time: { created: 100 },
      error: {
        type: "provider.quota",
        message: "The usage limit has been reached",
      },
    }));
    // A later failed record must not supply the reason for this terminal.
    writer.prepare(
      "INSERT INTO session_message VALUES('ses_failed',2,'idle',200,?)",
    ).run(JSON.stringify({
      outcome: "failed",
      time: { created: 200 },
      error: { type: "other", message: "Wrong terminal" },
    }));
    const db = new V2NativeDb(file);
    try {
      const scalar = db.lookup(["opcv2-ses_failed"])[0];
      const hydrated = metadata(db.facts(["opcv2-ses_failed"])[0]);
      for (const row of [scalar, hydrated]) {
        assertEquals(row.activity?.terminalOrigin, "historical");
        assertEquals(
          row.activity?.terminalFailure?.facts?.reason,
          "The usage limit has been reached",
        );
        assertEquals(
          row.activity?.terminalFailure?.facts?.recovery,
          "Check your provider quota or choose another available model, then send a new prompt.",
        );
      }
    } finally {
      db.close();
    }
  } finally {
    writer.close();
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("V2 supervision terminals paginate parent-first DESC with guarded subqueries and scalar activity clocks", () => {
  const root = Deno.makeTempDirSync({ prefix: "v2-terminals-desc-" });
  const file = root + "/native.db";
  const writer = new DatabaseSync(file);
  try {
    writer.exec(`
      CREATE TABLE project(id TEXT,worktree TEXT);
      INSERT INTO project VALUES('p','/repo');
      CREATE TABLE session_v2(
        id TEXT PRIMARY KEY,
        project_id TEXT,
        directory TEXT,
        parent_id TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        time_busy INTEGER,
        time_idle INTEGER,
        idle_outcome TEXT,
        title TEXT
      );
      CREATE TABLE session_message(
        id TEXT,
        session_id TEXT,
        type TEXT,
        seq INTEGER,
        time_created INTEGER,
        data TEXT
      );
      INSERT INTO session_v2 VALUES
        ('ses_z_parent','p','/repo',NULL,10,100,20,100,'succeeded','Parent'),
        ('ses_m_child','p','/repo','ses_z_parent',15,200,25,200,'failed','Failed child'),
        ('ses_a_shell','p','/repo',NULL,30,300,NULL,NULL,NULL,'Shell root'),
        ('ses_b_idle_only','p','/repo',NULL,40,400,NULL,NULL,NULL,'Non-terminal');
      INSERT INTO session_message VALUES
        ('m_bad','ses_z_parent','assistant',1,50,'{invalid-json'),
        ('m_child_idle','ses_m_child','idle',1,200,'{"outcome":"failed","error":{"type":"provider.quota","message":"Quota hit"}}'),
        ('m_shell','ses_a_shell','shell',1,300,'{"time":{"completed":350}}');
    `);
    const db = new V2NativeDb(file);
    try {
      const page1 = db.terminals("", 2);
      assertEquals(
        page1.map((row) => row.id),
        ["opcv2-ses_z_parent", "opcv2-ses_m_child"],
        "DESC scan must visit parent (higher inverted-timestamp ID) before child",
      );
      assertEquals(page1[0].timeUpdated, 100);
      assertEquals(page1[1].activity?.runID, "m_child_idle");
      assertEquals(page1[1].activity?.legacyAcknowledgement, {
        terminal: 200,
        runID: "m_child_idle",
      });
      assertEquals(
        page1[1].activity?.terminalFailure?.facts?.reason,
        "Quota hit",
      );
      const page2 = db.terminals(page1.at(-1)!.id, 2);
      assertEquals(page2.map((row) => row.id), ["opcv2-ses_a_shell"]);
      assertEquals(page2[0].activity?.terminal, 350);
      assertEquals(page2[0].timeUpdated, 350);
      const page3 = db.terminals(page2.at(-1)!.id, 2);
      assertEquals(page3, []);
    } finally {
      db.close();
    }
  } finally {
    writer.close();
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("V2 supervision terminals skip legacy V1 and empty roots before probing shell messages and use (session_id, time_created) index for idle lookups", () => {
  const root = Deno.makeTempDirSync({ prefix: "v2-terminals-shell-guard-" });
  const file = root + "/native.db";
  const writer = new DatabaseSync(file);
  try {
    writer.exec(`
      CREATE TABLE project(id TEXT,worktree TEXT);
      INSERT INTO project VALUES('p','/repo');
      CREATE TABLE session(id TEXT PRIMARY KEY,directory TEXT,time_created INTEGER);
      CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY,seq INTEGER NOT NULL,owner_id TEXT);
      CREATE TABLE session_v2(
        id TEXT PRIMARY KEY,
        project_id TEXT,
        directory TEXT,
        parent_id TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        time_busy INTEGER,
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
        data TEXT
      );
      CREATE INDEX session_message_session_type_seq_idx ON session_message(session_id,type,seq);
      CREATE INDEX session_message_session_time_created_id_idx ON session_message(session_id,time_created,id);
      INSERT INTO session VALUES ('ses_z_legacy','/repo',1);
      INSERT INTO session_v2 VALUES
        ('ses_z_legacy','p','/repo',NULL,1,10,NULL,NULL,NULL,'Legacy V1 root'),
        ('ses_y_empty','p','/repo',NULL,2,20,NULL,NULL,NULL,'Empty V2 root'),
        ('ses_m_parent','p','/repo',NULL,10,100,20,100,'succeeded','V2 parent'),
        ('ses_k_child','p','/repo','ses_m_parent',15,200,25,200,'failed','V2 child'),
        ('ses_a_shell','p','/repo',NULL,30,300,NULL,NULL,NULL,'V2 shell-only root');
      INSERT INTO event_sequence VALUES
        ('ses_z_legacy',5,NULL),
        ('ses_y_empty',1,NULL),
        ('ses_m_parent',4,NULL),
        ('ses_k_child',4,NULL),
        ('ses_a_shell',3,NULL);
      INSERT INTO session_message VALUES
        ('m_legacy_fake','ses_z_legacy','shell',1,10,'{"time":{"completed":11}}'),
        ('m_empty_fake','ses_y_empty','shell',1,20,'{"time":{"completed":21}}'),
        ('m_child_idle','ses_k_child','idle',1,200,'{"outcome":"failed","error":{"type":"provider.quota","message":"Quota hit"}}'),
        ('m_shell','ses_a_shell','shell',1,300,'{"time":{"completed":350}}');
    `);
    const db = new V2NativeDb(file);
    try {
      assertEquals(
        hasIndexPrefix(db.db, "session_message", [
          "session_id",
          "time_created",
        ]),
        true,
      );
      assertEquals(
        hasIndexPrefix(db.db, "session_message", ["type", "session_id"]),
        false,
      );
      assertEquals(
        shellRootCandidateSql({ legacySessions: true, eventSequences: true })
          .includes("FROM session old"),
        true,
      );
      assertEquals(
        shellRootCandidateSql({ legacySessions: true, eventSequences: true })
          .includes("FROM event_sequence es"),
        true,
      );
      const idlePredicate = idleMessagePredicateSql(true);
      assertEquals(idlePredicate.includes("+m.type='idle'"), true);
      const idlePlan = db.db.prepare(
        `EXPLAIN QUERY PLAN SELECT (SELECT m.id ${idlePredicate}) FROM session_v2 s WHERE s.id='ses_k_child'`,
      ).all().map((r) => String(r.detail)).join("\n");
      assertEquals(
        idlePlan.includes("session_message_session_time_created_id_idx"),
        true,
        idlePlan,
      );
      const page = db.terminals("", 10);
      assertEquals(
        page.map((row) => row.id),
        ["opcv2-ses_m_parent", "opcv2-ses_k_child", "opcv2-ses_a_shell"],
        "legacy V1 and empty V2 roots must not trigger shell EXISTS probes; real V2 idle + shell-only roots must still qualify",
      );
      assertEquals(page[1].activity?.runID, "m_child_idle");
      assertEquals(
        page[1].activity?.terminalFailure?.facts?.reason,
        "Quota hit",
      );
      assertEquals(page[2].activity?.terminal, 350);
      assertEquals(page[2].timeUpdated, 350);
    } finally {
      db.close();
    }
  } finally {
    writer.close();
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("V2 qualifying-idle ignores trailing empty succeeded idle after failed run and preserves genuine follow-up turns", () => {
  const root = Deno.makeTempDirSync({ prefix: "v2-qualifying-idle-" });
  const file = root + "/native.db";
  const writer = new DatabaseSync(file);
  try {
    writer.exec(`
      CREATE TABLE project(id TEXT,worktree TEXT);
      INSERT INTO project VALUES('p','/repo');
      CREATE TABLE session_v2(
        id TEXT PRIMARY KEY,
        project_id TEXT,
        directory TEXT,
        parent_id TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        time_busy INTEGER,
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
        data TEXT
      );
      CREATE INDEX session_message_session_type_seq_idx ON session_message(session_id,type,seq);
      CREATE INDEX session_message_session_seq_idx ON session_message(session_id,seq);
      CREATE INDEX session_message_session_time_created_id_idx ON session_message(session_id,time_created,id);
      INSERT INTO session_v2 VALUES
        ('ses_z_parent','p','/repo',NULL,10,100,20,100,'succeeded','Parent'),
        ('ses_m_empty_tail','p','/repo','ses_z_parent',100,150,240,250,'succeeded','Empty tail child'),
        ('ses_l_switch_tail','p','/repo','ses_z_parent',100,150,240,250,'succeeded','Switch tail child'),
        ('ses_k_followup','p','/repo','ses_z_parent',100,350,360,400,'succeeded','Followup child'),
        ('ses_j_seq1','p','/repo','ses_z_parent',100,100,90,100,'succeeded','Seq1 child'),
        ('ses_i_fallback','p','/repo','ses_z_parent',100,180,170,180,'succeeded','Fallback child');
      INSERT INTO session_message VALUES
        ('msg_u1','ses_m_empty_tail','user',1,100,'{}'),
        ('msg_a1','ses_m_empty_tail','assistant',2,150,'{}'),
        ('msg_fail','ses_m_empty_tail','idle',3,200,'{"outcome":"failed","error":{"type":"provider.content-filter","message":"Blocked by filter"}}'),
        ('msg_empty','ses_m_empty_tail','idle',4,250,'{"outcome":"succeeded"}'),
        ('msg_sw_a1','ses_l_switch_tail','assistant',1,150,'{}'),
        ('msg_sw_fail','ses_l_switch_tail','idle',2,200,'{"outcome":"failed","error":{"type":"provider.quota","message":"Quota exceeded"}}'),
        ('msg_sw_ctl','ses_l_switch_tail','agent-switched',3,210,'{}'),
        ('msg_sw_empty','ses_l_switch_tail','idle',4,250,'{"outcome":"succeeded"}'),
        ('msg_f_a1','ses_k_followup','assistant',1,150,'{}'),
        ('msg_f_fail','ses_k_followup','idle',2,200,'{"outcome":"failed"}'),
        ('msg_f_empty','ses_k_followup','idle',3,250,'{"outcome":"succeeded"}'),
        ('msg_f_u2','ses_k_followup','user',4,300,'{}'),
        ('msg_f_a2','ses_k_followup','assistant',5,350,'{}'),
        ('msg_f_real2','ses_k_followup','idle',6,400,'{"outcome":"succeeded"}'),
        ('msg_s1_idle','ses_j_seq1','idle',1,100,'{"outcome":"succeeded"}');
    `);
    const db = new V2NativeDb(file);
    try {
      const checkChild = (
        id: string,
        expected: {
          terminal: number;
          outcome: "succeeded" | "failed" | "interrupted";
          runID?: string;
          reason?: string;
        },
      ) => {
        const encoded = `opcv2-${id}`;
        const lookedUp = db.lookup([encoded])[0];
        const hydrated = metadata(db.facts([encoded])[0]);
        const termRow = db.terminalsByID([encoded])[0];
        for (const row of [lookedUp, hydrated, termRow]) {
          assertEquals(row.activity?.terminal, expected.terminal, id);
          assertEquals(row.activity?.outcome, expected.outcome, id);
          assertEquals(row.activity?.runID, expected.runID, id);
          assertEquals(
            row.activity?.terminalFailure?.facts?.reason,
            expected.reason,
            id,
          );
        }
      };
      checkChild("ses_m_empty_tail", {
        terminal: 200,
        outcome: "failed",
        runID: "msg_fail",
        reason: "Blocked by filter",
      });
      checkChild("ses_l_switch_tail", {
        terminal: 200,
        outcome: "failed",
        runID: "msg_sw_fail",
        reason: "Quota exceeded",
      });
      checkChild("ses_k_followup", {
        terminal: 400,
        outcome: "succeeded",
        runID: "msg_f_real2",
      });
      checkChild("ses_j_seq1", {
        terminal: 100,
        outcome: "succeeded",
        runID: "msg_s1_idle",
      });
      checkChild("ses_i_fallback", {
        terminal: 180,
        outcome: "succeeded",
        runID: undefined,
      });
      assertEquals(
        isQualifyingIdleMessage({ type: "idle", outcome: "succeeded" }, "idle"),
        false,
      );
      assertEquals(
        isQualifyingIdleMessage(
          { type: "idle", outcome: "failed" },
          "assistant",
        ),
        true,
      );
      assertEquals(
        isQualifyingIdleMessage({ type: "idle", outcome: "succeeded" }),
        true,
      );
      const qualifyingSql = qualifyingIdlePredicateSql("m");
      const plan = db.db.prepare(
        `EXPLAIN QUERY PLAN SELECT m.seq FROM session_message m WHERE m.session_id='ses_m_empty_tail' AND ${qualifyingSql} ORDER BY m.seq DESC LIMIT 1`,
      ).all().map((row) => String(row.detail)).join("\n");
      assertEquals(
        /\bSCAN session_message\b/.test(plan),
        false,
        `qualifying-idle must use index seeks only:\n${plan}`,
      );
    } finally {
      db.close();
    }
  } finally {
    writer.close();
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("V2 project seeds page materializes directory slice before evaluating message recency", () => {
  const root = Deno.makeTempDirSync({ prefix: "v2-projects-page-" });
  const file = root + "/native.db";
  const writer = new DatabaseSync(file);
  try {
    writer.exec(`
      CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT);
      INSERT INTO project VALUES ('p', '/dir-a');
      CREATE TABLE session_v2(
        id TEXT PRIMARY KEY,
        project_id TEXT,
        directory TEXT,
        parent_id TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        path TEXT
      );
      CREATE TABLE session_message(
        id TEXT PRIMARY KEY,
        session_id TEXT,
        type TEXT,
        seq INTEGER,
        time_created INTEGER,
        data TEXT
      );
      INSERT INTO session_v2 VALUES
        ('ses_a', 'p', '/dir-a', NULL, 10, 10, ''),
        ('ses_b', 'p', '/dir-b', NULL, 20, 20, ''),
        ('ses_c', 'p', '/dir-c', NULL, 30, 30, '');
      INSERT INTO session_message VALUES
        ('m_a', 'ses_a', 'assistant', 1, 100, '{"time":{"completed":150}}'),
        ('m_b', 'ses_b', 'assistant', 1, 200, '{invalid-json'),
        ('m_c', 'ses_c', 'assistant', 1, 300, '{"time":{"completed":350}}');
    `);
    const db = new V2NativeDb(file);
    try {
      const sql = projectSeedsPageSql(db.columns, db.messageClocks, false);
      assertEquals(sql.includes("WITH page AS MATERIALIZED"), true);
      const plan = db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(
        "",
        1,
      ).map((r) => String(r.detail)).join("\n");
      assertEquals(plan.includes("MATERIALIZE page"), true, plan);
      // Page 1 (limit 1) must only evaluate sessionRecencySql for /dir-a,
      // never scanning /dir-b's session_message rows outside the page.
      const page1 = db.projects("", 1);
      assertEquals(
        page1.map((row) => [row.directory, row.sessionCount, row.lastActivity]),
        [["/dir-a", 1, 150]],
      );
      const page3 = db.projects("/dir-b", 1);
      assertEquals(
        page3.map((row) => [row.directory, row.sessionCount, row.lastActivity]),
        [["/dir-c", 1, 350]],
      );
    } finally {
      db.close();
    }
  } finally {
    writer.close();
    Deno.removeSync(root, { recursive: true });
  }
});
