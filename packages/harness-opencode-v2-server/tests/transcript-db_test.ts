// SPDX-License-Identifier: LGPL-3.0-only
import { DatabaseSync } from "node:sqlite";
import { assert, assertEquals, assertThrows } from "@std/assert";
import { TranscriptReads } from "../transcript-reads.ts";
import { Messages, type NativeSession, SCAN_ROWS } from "../messages.ts";
import type { V2Client } from "../client.ts";
import { readNativeTranscriptFacts } from "../native-transcript-facts.ts";
import { opencodeV2SessionID as ids } from "../ids.ts";
const sid = ids.encode("ses_fixture");
function fixture(path = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,call_id TEXT,data TEXT);CREATE INDEX headers ON session_message(session_id,type,seq);`,
  );
  return db;
}
Deno.test("foreground transcript context uses the exact mapped session and native cutoff order", async function mappedTranscriptFacts() {
  const root = await Deno.makeTempDir();
  const path = `${root}/native.db`;
  const db = fixture(path);
  try {
    db.exec(`
      CREATE TABLE session_v2(id TEXT,project_id TEXT,directory TEXT);
      INSERT INTO session_v2 VALUES ('ses_fixture','project','/fixture');
      INSERT INTO session_message VALUES
        ('msg_user','ses_fixture','user',12,1,'{}'),
        ('msg_reply','ses_fixture','assistant',21,2,'{}'),
        ('msg_reverted','ses_fixture','user',27,3,'{}'),
        ('msg_other','ses_other','user',99,4,'{}');
    `);
    const raw = {
      id: "ses_fixture",
      projectID: "project",
      location: { directory: "/fixture" },
    } as NativeSession;
    const messages = new Messages(() =>
      ({
        service: { endpoint: { url: "http://fixture" }, pid: 1 },
        signal: new AbortController().signal,
        read() {
          throw new Error("A proven scalar read must not scan body pages");
        },
      }) as unknown as V2Client
    );
    const leases: string[] = [];
    const facts = await readNativeTranscriptFacts(
      {
        path: "/native/service.db",
        files: {
          local(input) {
            assertEquals(input.path, "/native/service.db");
            return Promise.resolve({ path });
          },
          shared() {
            throw new Error("Unexpected shared lookup");
          },
        },
        admission: {
          acquire({ lane }) {
            leases.push(lane);
            return Promise.resolve({
              release() {
                leases.push("released");
              },
            });
          },
        },
      },
      messages,
      {
        sessionID: sid,
        messages: ["msg_reply"],
        cutoff: "msg_reverted",
      },
      new AbortController().signal,
      "foreground",
      raw,
    );
    assert(facts.source.startsWith("sql:"));
    assertEquals(facts.contexts.msg_reply.order, 21);
    assertEquals(facts.contexts.msg_reply.replyTo, "msg_user");
    assertEquals(facts.cutoffOrder, 27);
    assertEquals(leases, ["foreground", "released", "foreground", "released"]);
  } finally {
    db.close();
    await Deno.remove(root, { recursive: true });
  }
});
for (const withInbox of [false, true]) {
  Deno.test(`failed selection anchors historical pending input despite later delivery and cancellation: inbox=${withInbox}`, () => {
    const db = fixture();
    try {
      db.exec(
        "CREATE TABLE event(id TEXT,aggregate_id TEXT,seq INTEGER,type TEXT,data TEXT)",
      );
      const event = db.prepare(
        "INSERT INTO event VALUES (?,'ses_fixture',?,?,?)",
      );
      const put = (seq: number, type: string, data: unknown) =>
        event.run(`evt_${seq}`, seq, `${type}.1`, JSON.stringify(data));
      put(2, "session.inbox.enqueued", {
        inboxID: "msg_queue",
        item: { type: "user", delivery: "queue" },
      });
      put(3, "session.inbox.enqueued", {
        inboxID: "msg_steer",
        item: { type: "user", delivery: "steer" },
      });
      put(4, "session.execution.failed", {});
      put(5, "session.inbox.cancelled", { inboxID: "msg_steer" });
      put(6, "session.execution.failed", {});
      put(7, "session.inbox.delivered", { inboxID: "msg_queue" });
      if (withInbox) {
        db.exec(
          `CREATE TABLE session_inbox(id TEXT,session_id TEXT,type TEXT,delivery TEXT,enqueued_seq INTEGER);
      INSERT INTO session_inbox VALUES ('msg_queue','ses_fixture','user','queue',2);`,
        );
      }
      const message = db.prepare(
        "INSERT INTO session_message VALUES (?,'ses_fixture',?,?,1,?)",
      );
      message.run("msg_old", "user", 1, "{}");
      message.run("msg_4", "idle", 4, JSON.stringify({ outcome: "failed" }));
      message.run("msg_6", "idle", 6, JSON.stringify({ outcome: "failed" }));
      const reads = new TranscriptReads(
        new Messages(() => {
          throw new Error("no API");
        }),
        () => db,
      );
      const facts = reads.sqlFacts({
        sessionID: sid,
        messages: ["msg_4", "msg_6"],
      })!;
      assertEquals(facts.contexts.msg_4.replyTo, "msg_steer");
      assertEquals(facts.contexts.msg_6.replyTo, "msg_queue");
    } finally {
      db.close();
    }
  });
}
Deno.test("stock V2 without a persisted journal anchors pending input by native enqueue sequence", () => {
  const db = fixture();
  try {
    db.exec(
      `CREATE TABLE session_inbox(id TEXT,session_id TEXT,type TEXT,delivery TEXT,enqueued_seq INTEGER);
      INSERT INTO session_inbox VALUES ('msg_queue','ses_fixture','user','queue',2),('msg_steer','ses_fixture','user','steer',3),('msg_later','ses_fixture','user','steer',8);
      INSERT INTO session_message VALUES ('msg_failure','ses_fixture','idle',4,1,'{"outcome":"failed"}');`,
    );
    const reads = new TranscriptReads(
      new Messages(() => {
        throw new Error("no API");
      }),
      () => db,
    );
    assertEquals(
      reads.sqlFacts({ sessionID: sid, messages: ["msg_failure"] })!.contexts
        .msg_failure.replyTo,
      "msg_steer",
    );
  } finally {
    db.close();
  }
});
for (const emptyJournal of [false, true]) {
  Deno.test(`current inbox cannot overwrite an older failure boundary: emptyJournal=${emptyJournal}`, () => {
    const db = fixture();
    try {
      db.exec(
        `CREATE TABLE session_inbox(id TEXT,session_id TEXT,type TEXT,delivery TEXT,enqueued_seq INTEGER);
        INSERT INTO session_inbox VALUES ('msg_queue','ses_fixture','user','queue',2);
        INSERT INTO session_message VALUES ('msg_old_failure','ses_fixture','idle',4,1,'{"outcome":"failed"}'),('msg_current_failure','ses_fixture','idle',8,1,'{"outcome":"failed"}');`,
      );
      if (emptyJournal) {
        db.exec(
          "CREATE TABLE event(id TEXT,aggregate_id TEXT,seq INTEGER,type TEXT,data TEXT)",
        );
      }
      const reads = new TranscriptReads(
        new Messages(() => {
          throw new Error("no API");
        }),
        () => db,
      );
      const facts = reads.sqlFacts({
        sessionID: sid,
        messages: ["msg_old_failure", "msg_current_failure"],
      })!;
      assertEquals(facts.contexts.msg_old_failure.replyTo, undefined);
      assertEquals(facts.contexts.msg_current_failure.replyTo, "msg_queue");
    } finally {
      db.close();
    }
  });
}
Deno.test("V2 native transcript facts use seq and scalar selections across page and cutoff boundaries", async () => {
  const db = fixture();
  try {
    const put = db.prepare(
      "INSERT INTO session_message VALUES (?,'ses_fixture',?,?,1,?)",
    );
    put.run(
      "msg_fork_2",
      "agent-switched",
      2,
      JSON.stringify({ agent: "plan" }),
    );
    put.run(
      "msg_fork_9",
      "user",
      9,
      JSON.stringify({ text: "private prompt" }),
    );
    put.run(
      "msg_fork_10",
      "assistant",
      10,
      JSON.stringify({
        agent: "plan",
        model: { providerID: "fake", id: "model", variant: "deep" },
        content: [{ type: "text", text: "private output" }],
        tokens: {
          input: 1,
          output: 2,
          reasoning: 3,
          cache: { read: 4, write: 5 },
        },
      }),
    );
    put.run(
      "msg_fork_11",
      "synthetic",
      11,
      JSON.stringify({ text: "generated context" }),
    );
    put.run(
      "msg_fork_12",
      "assistant",
      12,
      JSON.stringify({
        agent: "plan",
        model: { providerID: "fake", id: "model" },
      }),
    );
    put.run("msg_fork_13", "user", 13, JSON.stringify({ text: "reverted" }));
    const reads = new TranscriptReads(
      new Messages(() => {
        throw new Error("API must not be read");
      }),
      () => db,
    );
    const facts = await reads.facts({
      sessionID: sid,
      messages: ["msg_fork_10", "msg_fork_12"],
      cutoff: "msg_fork_13",
    }, new AbortController().signal);
    assertEquals(facts.source, "sql");
    assertEquals(facts.contexts.msg_fork_10.replyTo, "msg_fork_9");
    assertEquals(facts.contexts.msg_fork_12.replyTo, "msg_fork_9");
    assertEquals(facts.metadata.prompt, {
      id: "msg_fork_9",
      agent: "plan",
      model: { provider: "fake", model: "model" },
      variant: "deep",
    });
    assertEquals(facts.metadata.boundaries, [{
      turnID: "msg_fork_9",
      firstID: "msg_fork_10",
      lastID: "msg_fork_12",
      complete: true,
    }]);
    assertEquals(facts.cutoffOrder, 13);
    assert(!JSON.stringify(facts).includes("private"));
    const headers = reads.sqlHeaders(sid, undefined, 3)!;
    assertEquals(headers.map((r) => r.seq), [13, 12, 11]);
    assert(!JSON.stringify(headers).includes("generated context"));
  } finally {
    db.close();
  }
});
Deno.test("V2 on-demand tool labels combine split and legacy inline rows without input/output bodies", () => {
  const db = fixture();
  const observed: string[] = [];
  try {
    const split = {
      type: "tool",
      id: "split",
      name: "subagent",
      state: {
        status: "completed",
        input: { prompt: "secret" },
        metadata: { sessionID: "ses_child", title: "Inspect" },
        content: [{ type: "text", text: "private output" }],
      },
      time: { created: 1, completed: 2 },
    };
    db.prepare(
      "INSERT INTO session_part VALUES ('msg_owner','ses_fixture',0,'tool','split',?)",
    ).run(JSON.stringify(split));
    db.prepare(
      "INSERT INTO session_message VALUES ('msg_owner','ses_fixture','assistant',1,1,?)",
    ).run(
      JSON.stringify({ content: [{ ...split, id: "inline", name: "shell" }] }),
    );
    const reads = new TranscriptReads(
        new Messages(() => {
          throw new Error("no API");
        }),
        () => db,
        undefined,
        undefined,
        (operation) => observed.push(operation),
      ),
      tools = reads.tools(sid, ["msg_owner"])!;
    assertEquals(tools.map((t) => t.tool.id), [
      "msg_owner:tool:split",
      "msg_owner:tool:inline",
    ]);
    assertEquals(tools[0].child, "ses_child");
    assertEquals(observed, ["tools"]);
    assert(!JSON.stringify(tools).includes("secret"));
    assert(!JSON.stringify(tools).includes("private output"));
  } finally {
    db.close();
  }
});

Deno.test("V2 helper summaries aggregate split and inline calls without acquiring tool details", () => {
  const db = fixture(), observed: string[] = [];
  try {
    const put = db.prepare(
      "INSERT INTO session_part VALUES (?,'ses_fixture',?,'tool',?,?)",
    );
    for (let i = 0; i < 300; i++) {
      put.run(
        "msg_owner",
        i,
        `call_${i}`,
        JSON.stringify({
          name: "read",
          state: {
            status: "completed",
            input: { secret: "private input" },
            content: [{ text: "private output" }],
          },
          time: { created: i, completed: i + 1 },
        }),
      );
    }
    const inline = [{
      type: "tool",
      id: "inline",
      name: "subagent",
      state: {
        status: "running",
        metadata: { title: "Inspect", sessionID: "ses_child" },
        input: { secret: "private input" },
      },
      time: { created: 500 },
    }];
    db.prepare(
      "INSERT INTO session_message VALUES ('msg_owner','ses_fixture','assistant',1,1,?)",
    ).run(JSON.stringify({ content: inline }));
    db.prepare(
      "INSERT INTO session_message VALUES ('msg_empty','ses_fixture','user',2,2,'{}')",
    ).run();
    const reads = new TranscriptReads(
      new Messages(() => {
        throw new Error("No body API acquisition");
      }),
      () => db,
      undefined,
      undefined,
      (operation) => observed.push(operation),
    );
    reads.tools = () => {
      throw new Error("No tool-detail acquisition");
    };
    const rows = reads.helperAggregates(sid, ["msg_owner", "msg_empty"])!;
    assertEquals(rows, [{
      messageID: "msg_owner",
      toolCount: 301,
      current: { name: "task", title: "Inspect", startedAt: 500 },
    }]);
    assertEquals(observed, ["helpers"]);
    assert(!JSON.stringify(rows).includes("private"));
    assert(!JSON.stringify(rows).includes("ses_child"));
    assertEquals(reads.helperAggregates(sid, []), []);
    db.prepare("UPDATE session_message SET data='{}' WHERE id='msg_owner'")
      .run();
    assertEquals(reads.helperAggregates(sid, ["msg_owner"]), [{
      messageID: "msg_owner",
      toolCount: 300,
    }]);
    assertThrows(
      () => reads.helperAggregates(sid, Array(SCAN_ROWS + 1).fill("msg_owner")),
      RangeError,
    );
    db.exec("DELETE FROM session_part");
    assertEquals(reads.helperAggregates(sid, ["msg_owner"]), []);
    const unavailable = new TranscriptReads(
      new Messages(() => {
        throw new Error("No body fallback");
      }),
      () => undefined,
    );
    assertEquals(unavailable.helperAggregates(sid, ["msg_owner"]), undefined);
  } finally {
    db.close();
  }
});

Deno.test("V2 SQL facts prefer actual assistant turn model/agent over older switch rows", () => {
  const db = fixture();
  try {
    const put = db.prepare(
      "INSERT INTO session_message VALUES (?,'ses_fixture',?,?,1,?)",
    );
    // Dec 13 historical switch rows before the actual turn ran.
    put.run(
      "msg_sw_agent",
      "agent-switched",
      1,
      JSON.stringify({ agent: "plan" }),
    );
    put.run(
      "msg_sw_model",
      "model-switched",
      2,
      JSON.stringify({
        model: { providerID: "google", id: "gemini-4-neon", variant: "high" },
      }),
    );
    // Dec 16 turn that actually ran with a different model and agent.
    put.run("msg_user_actual", "user", 10, JSON.stringify({ text: "hello" }));
    put.run(
      "msg_asst_actual",
      "assistant",
      11,
      JSON.stringify({
        agent: "build",
        model: {
          providerID: "openrouter",
          id: "~google/gemini-neon-latest",
        },
      }),
    );
    const reads = new TranscriptReads(
      new Messages(() => {
        throw new Error("API must not be read");
      }),
      () => db,
    );
    const facts = reads.sqlFacts({
      sessionID: sid,
      messages: ["msg_user_actual", "msg_asst_actual"],
    })!;
    assertEquals(facts.contexts.msg_user_actual.agent, "build");
    assertEquals(facts.contexts.msg_user_actual.model, {
      providerID: "openrouter",
      id: "~google/gemini-neon-latest",
      variant: undefined,
    });
    assertEquals(facts.metadata.prompt, {
      id: "msg_user_actual",
      agent: "build",
      model: {
        provider: "openrouter",
        model: "~google/gemini-neon-latest",
      },
      variant: undefined,
    });

    // A switch AFTER the latest assistant turn becomes the next-prompt selection
    // while the completed user turn keeps the model it actually ran with.
    put.run(
      "msg_sw_post",
      "model-switched",
      12,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-4", variant: "low" },
      }),
    );
    const afterSwitch = reads.sqlFacts({
      sessionID: sid,
      messages: ["msg_user_actual"],
    })!;
    assertEquals(afterSwitch.contexts.msg_user_actual.model, {
      providerID: "openrouter",
      id: "~google/gemini-neon-latest",
      variant: undefined,
    });
    assertEquals(afterSwitch.metadata.prompt, {
      id: "msg_user_actual",
      agent: "build",
      model: { provider: "anthropic", model: "claude-4" },
      variant: "low",
    });

    // A pending user turn with no assistant yet falls back to the prior switch row.
    put.run("msg_user_pending", "user", 13, JSON.stringify({ text: "next" }));
    const pending = reads.sqlFacts({
      sessionID: sid,
      messages: ["msg_user_pending"],
    })!;
    assertEquals(pending.contexts.msg_user_pending.agent, "plan");
    assertEquals(pending.contexts.msg_user_pending.model, {
      providerID: "anthropic",
      id: "claude-4",
      variant: "low",
    });
  } finally {
    db.close();
  }
});

Deno.test("2.345: an unanswered prompt after a committed revert runs with the live session model", async () => {
  const root = await Deno.makeTempDir();
  const path = `${root}/native.db`;
  const db = fixture(path);
  try {
    db.exec(`
      CREATE TABLE session_v2(id TEXT,project_id TEXT,directory TEXT);
      INSERT INTO session_v2 VALUES ('ses_fixture','project','/fixture');
    `);
    const put = db.prepare(
      "INSERT INTO session_message VALUES (?,'ses_fixture',?,?,1,?)",
    );
    // The only switch row a revert left behind: the original Opus choice.
    put.run(
      "msg_sw_opus",
      "model-switched",
      1,
      JSON.stringify({ model: { providerID: "claude-agent", id: "opus" } }),
    );
    put.run("msg_user_old", "user", 2, JSON.stringify({ text: "earlier" }));
    put.run(
      "msg_asst_old",
      "assistant",
      3,
      JSON.stringify({
        agent: "build",
        model: { providerID: "opencode", id: "gemini-4-neon" },
      }),
    );
    // The Neon switch that preceded this prompt was deleted with the reverted
    // tail; the prompt has no reply yet.
    put.run("msg_user_new", "user", 9, JSON.stringify({ text: "after" }));
    const neon = {
      providerID: "openrouter",
      id: "~google/gemini-neon-latest",
      variant: "default",
    };
    const raw = {
      id: "ses_fixture",
      projectID: "project",
      location: { directory: "/fixture" },
      model: neon,
    } as NativeSession;
    const messages = new Messages(() =>
      ({
        service: { endpoint: { url: "http://fixture" }, pid: 1 },
        signal: new AbortController().signal,
        read() {
          throw new Error("A proven scalar read must not scan body pages");
        },
      }) as unknown as V2Client
    );
    const source = {
      path: "/native/service.db",
      files: {
        local: () => Promise.resolve({ path }),
        shared() {
          throw new Error("Unexpected shared lookup");
        },
      },
      admission: {
        acquire: () => Promise.resolve({ release() {} }),
      },
    } as Parameters<typeof readNativeTranscriptFacts>[0];
    const read = (session: NativeSession) =>
      readNativeTranscriptFacts(
        source,
        messages,
        { sessionID: sid, messages: ["msg_user_new"] },
        new AbortController().signal,
        "foreground",
        session,
      );
    const facts = await read(raw);
    assert(facts.source.startsWith("sql:"));
    assertEquals(facts.contexts.msg_user_new.model, neon);
    assertEquals(facts.metadata.prompt?.model, {
      provider: "openrouter",
      model: "~google/gemini-neon-latest",
    });
    // A staged rewind keeps history's selection at its cutoff.
    const staged = await read({
      ...raw,
      revert: { messageID: "msg_user_old" },
    } as NativeSession);
    assertEquals(staged.contexts.msg_user_new.model, {
      providerID: "claude-agent",
      id: "opus",
      variant: undefined,
    });
    // Once the reply exists, the turn's actual selection speaks.
    put.run(
      "msg_asst_new",
      "assistant",
      10,
      JSON.stringify({
        agent: "build",
        model: { providerID: "openrouter", id: "~google/gemini-neon-latest" },
      }),
    );
    const answered = await read({
      ...raw,
      model: { providerID: "claude-agent", id: "opus" },
    } as NativeSession);
    assertEquals(answered.contexts.msg_user_new.model, {
      providerID: "openrouter",
      id: "~google/gemini-neon-latest",
      variant: undefined,
    });
  } finally {
    db.close();
    await Deno.remove(root, { recursive: true });
  }
});
