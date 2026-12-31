// SPDX-License-Identifier: LGPL-3.0-only
import { DatabaseSync } from "node:sqlite";
import { assertEquals } from "@std/assert";
import { mapMessage } from "../classify.ts";
import { opencodeV2SessionID as ids } from "../ids.ts";
import { Messages, type NativeMessage } from "../messages.ts";
import {
  factsFrom,
  readNativeUsage,
  scalarMessage,
  TranscriptReads,
} from "../transcript-reads.ts";
import {
  isSyntheticTurnAnchorSource,
  isTurnAnchorMessage,
  parseScalarSyntheticSource,
  syntheticSourceFromMetadata,
  turnAnchorSQL,
} from "../turn-anchor.ts";
import {
  legacyTranscriptFixture,
  presentedMessage,
} from "./legacy-transcript-fixture.ts";
import { replayTranscript } from "../../../tests/support/transcript-observation.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import type { V2Client } from "../client.ts";
import type { MessagePolicy } from "../native-policies.ts";

type ContentOp = Parameters<
  Parameters<typeof legacyTranscriptFixture>[0]["content"]
>[1];

const sid = ids.encode("ses_turn_anchor");
const policy: MessagePolicy = {
  bridgepages: 4,
  prefetchms: 1000,
  prefetchbytes: 100000,
  coolms: 1000,
  preloadms: 1000,
  concurrency: 2,
  replayops: 128,
  replaybytes: 1048576,
  recoveryconcurrency: 2,
  recoverypending: 32,
  retryms: 100,
};

function user(id: string, created = 1): NativeMessage {
  return { id, type: "user", text: "TLDR?", time: { created } };
}
function assistant(
  id: string,
  created = 2,
  completed?: number,
): NativeMessage {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "fake", id: "model" },
    content: [{ type: "text", text: `Reply ${id}` }],
    time: { created, ...(completed === undefined ? {} : { completed }) },
  };
}
function idle(id: string, created = 3): NativeMessage {
  return { id, type: "idle", outcome: "succeeded", time: { created } };
}

Deno.test("turn-anchor helpers recognize user prompts and subagent/shell synthetics only", () => {
  assertEquals(isSyntheticTurnAnchorSource("subagent"), true);
  assertEquals(isSyntheticTurnAnchorSource("shell"), true);
  assertEquals(isSyntheticTurnAnchorSource("retry"), false);
  assertEquals(isSyntheticTurnAnchorSource(undefined), false);
  assertEquals(syntheticSourceFromMetadata({ source: "subagent" }), "subagent");
  assertEquals(syntheticSourceFromMetadata({ source: "shell" }), "shell");
  assertEquals(syntheticSourceFromMetadata({}), undefined);
  assertEquals(isTurnAnchorMessage({ type: "user" }), true);
  assertEquals(
    isTurnAnchorMessage({
      type: "synthetic",
      metadata: { source: "subagent" },
    }),
    true,
  );
  assertEquals(
    isTurnAnchorMessage({ type: "synthetic", syntheticSource: "shell" }),
    true,
  );
  assertEquals(isTurnAnchorMessage({ type: "synthetic" }), false);
  assertEquals(
    isTurnAnchorMessage({ type: "synthetic", metadata: {} }),
    false,
  );
  assertEquals(isTurnAnchorMessage({ type: "assistant" }), false);
  assertEquals(
    parseScalarSyntheticSource(JSON.stringify({ syntheticSource: "subagent" })),
    "subagent",
  );
  assertEquals(parseScalarSyntheticSource("not-json"), undefined);
  assertEquals(turnAnchorSQL("u").includes("$.metadata.source"), true);
});

for (const source of ["subagent", "shell"] as const) {
  Deno.test(`V2 factsFrom separates turnAnchor on ${source} synthetic while keeping metadata.prompt on real user`, () => {
    const syn: NativeMessage = {
      id: `msg_syn_${source}`,
      type: "synthetic",
      text: `${source} finished`,
      description: "Execute checks",
      metadata: source === "subagent"
        ? {
          source: "subagent",
          agent: "general",
          childID: "ses_child",
          state: "completed",
        }
        : { source: "shell", shellID: "sh_1", jobID: "job_1", state: "exited" },
      time: { created: 4 },
    };
    const rows: NativeMessage[] = [
      user("msg_u1", 1),
      assistant("msg_a1", 2, 3),
      idle("msg_i1", 3),
      syn,
      assistant("msg_a2", 5),
    ];
    const facts = factsFrom(
      rows.map((r, i) => scalarMessage(r, i + 1)),
      rows.map((r) => r.id),
    );
    assertEquals(facts.contexts.msg_a1.replyTo, "msg_u1");
    assertEquals(facts.contexts.msg_i1.replyTo, "msg_u1");
    assertEquals(facts.contexts[syn.id].replyTo, undefined);
    assertEquals(facts.contexts.msg_a2.replyTo, syn.id);
    assertEquals(facts.metadata.prompt?.id, "msg_u1");
    assertEquals(facts.metadata.turnAnchor, syn.id);
    assertEquals(facts.metadata.boundaries, [
      { turnID: "msg_u1", firstID: "msg_a1", lastID: "msg_a1", complete: true },
      { turnID: syn.id, firstID: "msg_a2", lastID: "msg_a2", complete: true },
    ]);

    const mapped = rows.flatMap((r) => {
      const m = mapMessage(r, sid, facts.contexts[r.id]);
      return m ? [presentedMessage(m)] : [];
    });
    const projection = replayTranscript([]);
    projection.reset(mapped);
    assertEquals(projection.state.records.keys, [
      "msg_u1",
      "reply:msg_u1",
      "activity:msg_i1",
      `activity:${syn.id}`,
      `reply:${syn.id}`,
    ]);
    assertEquals(
      projection.state.records.groups["activity:msg_i1"].completionOf,
      "reply:msg_u1",
    );
    assertEquals(
      projection.state.records.groups["activity:msg_i1"].members,
      ["msg_i1"],
    );
    assertEquals(
      projection.state.records.groups[`activity:${syn.id}`].members,
      [syn.id],
    );
    assertEquals(
      projection.state.repliesByID["reply:msg_u1"].runStatus?.state,
      "done",
    );
    assertEquals(
      projection.state.repliesByID[`reply:${syn.id}`].runStatus?.state,
      "running",
    );
    if (source === "subagent") {
      assertEquals(
        projection.state.records.groups[`activity:${syn.id}`].title,
        "1 helper finished",
      );
    }
  });
}

Deno.test("V2 sqlFacts, sqlHeaders and readNativeUsage separate subagent/shell synthetic turns from real user prompts", async () => {
  const root = await Deno.makeTempDir();
  const path = `${root}/native.db`;
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);
      CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,call_id TEXT,data TEXT);
      CREATE INDEX headers ON session_message(session_id,type,seq);
    `);
    const put = db.prepare(
      "INSERT INTO session_message VALUES (?,'ses_turn_anchor',?,?,?,?)",
    );
    put.run("msg_u1", "user", 1, 10, JSON.stringify({ text: "TLDR?" }));
    put.run(
      "msg_a1",
      "assistant",
      2,
      20,
      JSON.stringify({
        agent: "build",
        model: { providerID: "fake", id: "model" },
        tokens: { input: 10, output: 5 },
        cost: 0.01,
        time: { created: 20, completed: 30 },
      }),
    );
    put.run(
      "msg_i1",
      "idle",
      3,
      31,
      JSON.stringify({ outcome: "succeeded" }),
    );
    put.run(
      "msg_syn_sub",
      "synthetic",
      4,
      40,
      JSON.stringify({
        text: "helper done",
        metadata: { source: "subagent", agent: "general", state: "completed" },
      }),
    );
    put.run(
      "msg_a2",
      "assistant",
      5,
      50,
      JSON.stringify({
        agent: "build",
        model: { providerID: "fake", id: "model" },
        tokens: { input: 20, output: 8 },
        cost: 0.02,
        time: { created: 50, completed: 60 },
      }),
    );
    put.run(
      "msg_syn_retry",
      "synthetic",
      6,
      65,
      JSON.stringify({ text: "Continue from where you left off." }),
    );
    put.run(
      "msg_a3",
      "assistant",
      7,
      70,
      JSON.stringify({
        agent: "build",
        model: { providerID: "fake", id: "model" },
        tokens: { input: 30, output: 12 },
        cost: 0.03,
        time: { created: 70, completed: 80 },
      }),
    );

    const messages = new Messages(() => {
      throw new Error("API must not be read");
    });
    const reads = new TranscriptReads(messages, () => db);
    const facts = reads.sqlFacts({
      sessionID: sid,
      messages: ["msg_u1", "msg_a1", "msg_syn_sub", "msg_a2", "msg_a3"],
    })!;
    assertEquals(facts.contexts.msg_a1.replyTo, "msg_u1");
    assertEquals(facts.contexts.msg_a2.replyTo, "msg_syn_sub");
    // Generic retry continuation synthetic stays on the preceding subagent turn.
    assertEquals(facts.contexts.msg_a3.replyTo, "msg_syn_sub");
    assertEquals(facts.metadata.prompt?.id, "msg_u1");
    assertEquals(facts.metadata.turnAnchor, "msg_syn_sub");
    assertEquals(facts.metadata.boundaries, [
      { turnID: "msg_u1", firstID: "msg_a1", lastID: "msg_a1", complete: true },
      {
        turnID: "msg_syn_sub",
        firstID: "msg_a2",
        lastID: "msg_a3",
        complete: true,
      },
    ]);

    const headers = reads.sqlHeaders(sid, undefined, 10)!;
    const byID = new Map(headers.map((h) => [h.id, h]));
    assertEquals(byID.get("msg_a1")?.usage?.turnID, "msg_u1");
    assertEquals(byID.get("msg_a2")?.usage?.turnID, "msg_syn_sub");
    assertEquals(byID.get("msg_a3")?.usage?.turnID, "msg_syn_sub");
    assertEquals(byID.get("msg_syn_sub")?.syntheticSource, "subagent");
    assertEquals(byID.get("msg_syn_retry")?.syntheticSource, undefined);

    const source = {
      path,
      files: {
        local: () => Promise.resolve({ path }),
        shared: () => Promise.reject(new Error("unexpected shared")),
      },
      admission: {
        acquire: () => Promise.resolve({ release() {} }),
      },
    };
    const u1Usage = await readNativeUsage(
      source,
      messages,
      sid,
      "msg_u1",
      new AbortController().signal,
    );
    assertEquals(u1Usage.calls.map((c) => c.id), ["msg_a1"]);
    const synUsage = await readNativeUsage(
      source,
      messages,
      sid,
      "msg_syn_sub",
      new AbortController().signal,
    );
    assertEquals(synUsage.calls.map((c) => c.id), ["msg_a2", "msg_a3"]);
  } finally {
    db.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("V2 live session.synthetic(subagent) advances baseline turnAnchor for next step without changing prompt", async () => {
  const events: ContentOp[] = [];
  const rawSession = {
    id: "ses_turn_anchor",
    projectID: "proj",
    location: { directory: "/proj" },
    time: { created: 1, updated: 2 },
  };
  const initialRows = [user("msg_u1", 1), assistant("msg_a1", 2, 3)];
  const api = {
    session: {
      inbox: { list: () => Promise.resolve([]) },
      get: () => Promise.resolve(rawSession),
    },
    message: {
      list: () =>
        Promise.resolve({ data: [...initialRows].reverse(), cursor: {} }),
    },
  };
  const client = {
    service: { endpoint: { url: "http://fixture" }, pid: 1, version: "2.2.6" },
    signal: new AbortController().signal,
    read: <T>(fn: (api: unknown) => Promise<T>) => fn(api),
  } as unknown as V2Client;
  const transcript = legacyTranscriptFixture({
    publication: testPublication(),
    client: () => client,
    policy,
    content: (_id, op) => events.push(op),
    diagnostic: (error) => {
      throw error;
    },
    invalidated() {},
    facts: (input) =>
      Promise.resolve(
        factsFrom(
          initialRows.map((r, i) => scalarMessage(r, i + 1)),
          input.messages,
        ),
      ),
  });
  transcript.subscriptions(sid, 1);
  try {
    await transcript.page(sid);
    await transcript.event({
      id: "evt_syn_live",
      type: "session.synthetic",
      created: 4,
      durable: { aggregateID: "ses_turn_anchor", seq: 4 },
      data: {
        sessionID: "ses_turn_anchor",
        text: "helper finished",
        description: "Run checks",
        metadata: { source: "subagent", agent: "general", state: "completed" },
      },
    });
    await transcript.event({
      id: "evt_step_live",
      type: "session.step.started",
      created: 5,
      durable: { aggregateID: "ses_turn_anchor", seq: 5 },
      data: {
        sessionID: "ses_turn_anchor",
        assistantMessageID: "msg_a2_live",
        agent: "build",
        model: { providerID: "fake", id: "model" },
        started: 5,
      },
    });
    const started = events.find((op) =>
      op.op === "message.upsert" && op.message.id === "msg_a2_live"
    );
    assertEquals(
      started?.op === "message.upsert" && started.message.role === "assistant"
        ? started.message.replyTo
        : undefined,
      "msg_syn_live",
    );
  } finally {
    await transcript.stop();
  }
});
