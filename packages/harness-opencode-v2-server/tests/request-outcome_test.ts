// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { mapMessage, requestOutcome, requestPatterns } from "../classify.ts";
import {
  advanceOpenTurn,
  factsFrom,
  resolveMidTurnReplyTo,
  scalarMessage,
  TranscriptReads,
} from "../transcript-reads.ts";
import {
  resolveActiveTurnReplyTo,
  shouldApplyOpenTurnSnapshot,
} from "../transcript.ts";
import type { Messages, NativeMessage } from "../messages.ts";

Deno.test("requestPatterns extracts unique non-empty strings from patterns or resources", () => {
  assertEquals(
    requestPatterns({ patterns: ["/a", " /b ", "/a", "", 42] }),
    ["/a", "/b"],
  );
  assertEquals(
    requestPatterns({ patterns: [], resources: ["/c", "/c", "/d"] }),
    ["/c", "/d"],
  );
  assertEquals(requestPatterns(undefined), []);
});

Deno.test("requestOutcome records unique permission patterns from request resources and patterns while preserving title and detail", () => {
  const fromResources = requestOutcome(
    {
      type: "permission.replied",
      created: 1000,
      data: {
        sessionID: "ses_1",
        requestID: "per_res",
        reply: "once",
        actor: "auto",
      },
    },
    "opcv2-ses_1",
    "per_res",
    {
      id: "per_res",
      action: "external_directory",
      resources: [
        "/home/user/Documents/otk/*",
        "/home/user/TemporaryFiles/otk/*",
        "/home/user/Documents/otk/*",
      ],
    },
  );
  const resPart = fromResources.parts[0];
  assertEquals(resPart.kind, "external");
  if (resPart.kind === "external") {
    assertEquals(resPart.activity?.title, "Permission once");
    assertEquals(resPart.activity?.detail, "external_directory");
    assertEquals(resPart.activity?.parameters, [
      { key: "actor", label: "actor", value: "auto" },
      { key: "outcome", label: "outcome", value: "once" },
      {
        key: "patterns",
        label: "patterns",
        value: "/home/user/Documents/otk/*, /home/user/TemporaryFiles/otk/*",
      },
      { key: "requestID", label: "requestID", value: "per_res" },
    ]);
  }

  const fromPatterns = requestOutcome(
    {
      type: "permission.replied",
      created: 2000,
      data: {
        sessionID: "ses_1",
        requestID: "per_pat",
        reply: "always",
      },
    },
    "opcv2-ses_1",
    "per_pat",
    {
      id: "per_pat",
      title: "External read",
      patterns: ["/etc/hosts", "  /opt/config  ", "/etc/hosts", ""],
    },
  );
  const patPart = fromPatterns.parts[0];
  assertEquals(patPart.kind, "external");
  if (patPart.kind === "external") {
    assertEquals(patPart.activity?.title, "Permission always");
    assertEquals(patPart.activity?.detail, "External read");
    assertEquals(
      patPart.activity?.parameters?.find((p) => p.key === "patterns"),
      { key: "patterns", label: "patterns", value: "/etc/hosts, /opt/config" },
    );
  }

  const empty = requestOutcome(
    {
      type: "permission.replied",
      created: 3000,
      data: {
        sessionID: "ses_1",
        requestID: "per_empty",
        reply: "once",
      },
    },
    "opcv2-ses_1",
    "per_empty",
    {
      id: "per_empty",
      action: "bash",
      resources: [],
    },
  );
  const emptyPart = empty.parts[0];
  assertEquals(emptyPart.kind, "external");
  if (emptyPart.kind === "external") {
    assertEquals(emptyPart.activity?.title, "Permission once");
    assertEquals(emptyPart.activity?.detail, "bash");
    assertEquals(
      emptyPart.activity?.parameters?.find((p) => p.key === "patterns"),
      undefined,
    );
  }
});

Deno.test("2.408: requestOutcome attaches replyTo when given an active turn and omits it when idle", () => {
  const event = {
    type: "permission.replied" as const,
    created: 4000,
    data: {
      sessionID: "ses_1",
      requestID: "per_turn",
      reply: "once",
    },
  };
  const midTurn = requestOutcome(
    event,
    "opcv2-ses_1",
    "per_turn",
    { id: "per_turn", action: "external_directory" },
    "msg_user_1",
  );
  assertEquals(midTurn.role, "context");
  assertEquals(
    midTurn.role === "context" ? midTurn.replyTo : undefined,
    "msg_user_1",
  );

  const idle = requestOutcome(
    event,
    "opcv2-ses_1",
    "per_turn",
    { id: "per_turn", action: "external_directory" },
  );
  assertEquals(idle.role === "context" ? idle.replyTo : undefined, undefined);

  // Question and form outcomes never receive replyTo even when a turn is open.
  const questionOutcome = requestOutcome(
    {
      type: "form.replied",
      created: 4100,
      data: { sessionID: "ses_1", requestID: "frm_q1", answer: "Yes" },
    },
    "opcv2-ses_1",
    "frm_q1",
    { id: "frm_q1", title: "Proceed?", metadata: { kind: "question" } },
    "msg_user_1",
  );
  const formOutcome = requestOutcome(
    {
      type: "form.cancelled",
      created: 4200,
      data: { sessionID: "ses_1", requestID: "frm_f1" },
    },
    "opcv2-ses_1",
    "frm_f1",
    { id: "frm_f1", title: "Config form" },
    "msg_user_1",
  );
  assertEquals(
    questionOutcome.role === "context" ? questionOutcome.replyTo : undefined,
    undefined,
  );
  assertEquals(
    formOutcome.role === "context" ? formOutcome.replyTo : undefined,
    undefined,
  );
});

Deno.test("2.408: advanceOpenTurn, resolveMidTurnReplyTo, resolveActiveTurnReplyTo, factsFrom, and sqlFacts attach mid-turn system rows only while a turn is open", () => {
  // Pure helper unit assertions.
  assertEquals(
    advanceOpenTurn(undefined, { id: "u1", type: "user" }, "u1"),
    "u1",
  );
  assertEquals(
    advanceOpenTurn("u1", { id: "sys1", type: "system" }, "u1"),
    "u1",
  );
  assertEquals(
    advanceOpenTurn("u1", { id: "idle1", type: "idle" }, "u1"),
    undefined,
  );
  assertEquals(
    advanceOpenTurn("u1", { id: "cmp1", type: "compaction" }, "u1"),
    undefined,
  );
  assertEquals(
    advanceOpenTurn(undefined, { id: "a2", type: "assistant" }, "u1"),
    "u1",
  );
  assertEquals(
    resolveMidTurnReplyTo({
      type: "system",
      turnAnchor: "u1",
      openTurn: undefined,
    }),
    undefined,
  );
  assertEquals(
    resolveMidTurnReplyTo({ type: "system", turnAnchor: "u1", openTurn: "u1" }),
    "u1",
  );
  assertEquals(
    resolveMidTurnReplyTo({
      type: "assistant",
      turnAnchor: "u1",
      openTurn: undefined,
    }),
    "u1",
  );
  assertEquals(
    resolveActiveTurnReplyTo({ openTurn: "u1" }),
    "u1",
  );
  assertEquals(
    resolveActiveTurnReplyTo({
      existingReplyTo: "u0",
      liveReplyTo: "u1",
      openTurn: "u2",
    }),
    "u0",
  );
  assertEquals(resolveActiveTurnReplyTo({}), undefined);

  const rawRows: NativeMessage[] = [
    {
      id: "sys_pre",
      type: "system",
      description: "Instructions updated",
      text: "Pre-prompt system row",
      time: { created: 10 },
    },
    {
      id: "u1",
      type: "user",
      text: "Run checks",
      time: { created: 20 },
    },
    {
      id: "a1",
      type: "assistant",
      agent: "build",
      model: { providerID: "p", id: "m" },
      content: [],
      time: { created: 30, completed: 40 },
    },
    {
      id: "sys_mid",
      type: "system",
      description: "Instructions updated",
      text: "Mid-turn system row",
      time: { created: 50 },
    },
    {
      id: "a2",
      type: "assistant",
      agent: "build",
      model: { providerID: "p", id: "m" },
      content: [],
      time: { created: 60, completed: 70 },
    },
    {
      id: "idle1",
      type: "idle",
      outcome: "succeeded",
      time: { created: 80 },
    },
    {
      id: "sys_post",
      type: "system",
      description: "Instructions updated",
      text: "Post-idle system row",
      time: { created: 90 },
    },
  ];
  const wanted = rawRows.map((row) => row.id);
  const scanned = factsFrom(
    rawRows.map((row, idx) => scalarMessage(row, idx + 1)),
    wanted,
  );
  assertEquals(scanned.contexts.sys_pre.replyTo, undefined);
  assertEquals(scanned.contexts.sys_mid.replyTo, "u1");
  assertEquals(scanned.contexts.sys_post.replyTo, undefined);
  assertEquals(scanned.metadata.openTurn, undefined);

  // Mid-turn snapshot (before idle) exposes openTurn = "u1".
  const openFacts = factsFrom(
    rawRows.slice(0, 4).map((row, idx) => scalarMessage(row, idx + 1)),
    ["u1", "a1", "sys_mid"],
  );
  assertEquals(openFacts.metadata.openTurn, "u1");
  assertEquals(openFacts.contexts.sys_mid.replyTo, "u1");

  // mapMessage copies context.replyTo onto system records and omits it when absent.
  const mappedMid = mapMessage(
    rawRows[3],
    "opcv2-ses_1",
    scanned.contexts.sys_mid,
  );
  const mappedPost = mapMessage(
    rawRows[6],
    "opcv2-ses_1",
    scanned.contexts.sys_post,
  );
  assertEquals(
    mappedMid.role === "context" ? mappedMid.replyTo : undefined,
    "u1",
  );
  assertEquals(
    mappedPost.role === "context" ? mappedPost.replyTo : undefined,
    undefined,
  );

  // Verify sqlFacts produces identical mid-turn / pre-prompt / post-idle replyTo.
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE session_message (
        session_id TEXT NOT NULL,
        id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        type TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    const insert = db.prepare(
      "INSERT INTO session_message (session_id, id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)",
    );
    rawRows.forEach((row, index) => {
      insert.run(
        "ses_1",
        row.id,
        row.type,
        index + 1,
        row.time.created,
        JSON.stringify(row),
      );
    });
    const reads = new TranscriptReads({} as Messages, () => db);
    const sqlResult = reads.sqlFacts({
      sessionID: "opcv2-ses_1",
      messages: wanted,
    })!;
    assertEquals(sqlResult.contexts.sys_pre.replyTo, undefined);
    assertEquals(sqlResult.contexts.sys_mid.replyTo, "u1");
    assertEquals(sqlResult.contexts.sys_post.replyTo, undefined);
    assertEquals(sqlResult.metadata.openTurn, undefined);

    const openSql = reads.sqlFacts({
      sessionID: "opcv2-ses_1",
      messages: ["sys_mid"],
      cutoff: "idle1",
    })!;
    assertEquals(openSql.contexts.sys_mid.replyTo, "u1");
    assertEquals(openSql.metadata.openTurn, "u1");
  } finally {
    db.close();
  }
});

Deno.test("2.408: explicit native parentID on assistant governs openTurn for following system row in scanned and SQL paths", () => {
  assertEquals(shouldApplyOpenTurnSnapshot(0, 0), true);
  assertEquals(shouldApplyOpenTurnSnapshot(0, 1), false);

  const rawRows: NativeMessage[] = [
    { id: "u1", type: "user", text: "First prompt", time: { created: 10 } },
    { id: "u2", type: "user", text: "Queued prompt", time: { created: 20 } },
    {
      id: "a1",
      type: "assistant",
      agent: "build",
      model: { providerID: "p", id: "m" },
      metadata: { parentID: "u1" },
      content: [],
      time: { created: 30, completed: 40 },
    },
    {
      id: "sys_after_a1",
      type: "system",
      description: "Instructions updated",
      text: "System update during u1",
      time: { created: 50 },
    },
  ];
  const scalars = rawRows.map((row, idx) => scalarMessage(row, idx + 1));
  assertEquals(scalars[2].parentID, "u1");
  assertEquals(
    advanceOpenTurn("u2", scalars[2], "u2"),
    "u1",
  );
  const scanned = factsFrom(scalars, ["a1", "sys_after_a1"]);
  assertEquals(scanned.contexts.sys_after_a1.replyTo, "u1");
  assertEquals(scanned.metadata.openTurn, "u1");

  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE session_message (
        session_id TEXT NOT NULL,
        id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        type TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    const insert = db.prepare(
      "INSERT INTO session_message (session_id, id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)",
    );
    rawRows.forEach((row, index) => {
      insert.run(
        "ses_parent",
        row.id,
        row.type,
        index + 1,
        row.time.created,
        JSON.stringify(row),
      );
    });
    const reads = new TranscriptReads({} as Messages, () => db);
    const headers = reads.sqlHeaders("opcv2-ses_parent", undefined, 10)!;
    assertEquals(headers.find((h) => h.id === "a1")?.parentID, "u1");
    const sqlResult = reads.sqlFacts({
      sessionID: "opcv2-ses_parent",
      messages: ["a1", "sys_after_a1"],
    })!;
    assertEquals(sqlResult.contexts.sys_after_a1.replyTo, "u1");
    assertEquals(sqlResult.metadata.openTurn, "u1");
  } finally {
    db.close();
  }
});
