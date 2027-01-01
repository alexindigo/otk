// SPDX-License-Identifier: LGPL-3.0-only
import { DatabaseSync } from "node:sqlite";
import { assert, assertEquals } from "@std/assert";
import {
  assistantTurnSettled,
  mapMessage,
  nativeRunStatus,
} from "../classify.ts";
import {
  OpencodeV2TranscriptDigestSink,
  turnTerminalSQL,
  type V2DigestStorage,
} from "../digest.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import { opencodeV2SessionID as ids } from "../ids.ts";
import { Messages, nativeCursor, type NativeMessage } from "../messages.ts";
import { MESSAGE_PAGE_SIZE } from "../native-page-order.ts";
import type { MessagePolicy } from "../native-policies.ts";
import {
  buildSettledTurnHeader,
  resolveNativePageLimit,
  shouldReplaceLastTurnAssistant,
} from "../transcript.ts";
import {
  factsFrom,
  isTurnSettledByFollower,
  MAX_NEWEST_TURN_ROWS,
  newestTurnRawLimit,
  scalarMessage,
  shouldExpandNewestTurnPage,
  TranscriptReads,
} from "../transcript-reads.ts";
import type { V2Client } from "../client.ts";
import { cfg } from "../../../tests/support/config.ts";
import { replayTranscript } from "../../../tests/support/transcript-observation.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import {
  legacyTranscriptFixture,
  presentedMessage,
} from "./legacy-transcript-fixture.ts";

type ContentOp = Parameters<
  Parameters<typeof legacyTranscriptFixture>[0]["content"]
>[1];

const sid = ids.encode("ses_2453a");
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

function userMsg(id: string, created: number, text = "prompt"): NativeMessage {
  return { id, type: "user", text, time: { created } };
}

function assistantMsg(
  id: string,
  created: number,
  completed?: number,
): NativeMessage {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "fake", id: "model" },
    cost: 0.01,
    tokens: {
      input: 10,
      output: 5,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    content: [{ type: "text", text: `Reply ${id}` }],
    time: { created, ...(completed === undefined ? {} : { completed }) },
  };
}

function syntheticAnchor(
  id: string,
  source: "shell" | "subagent",
  created: number,
): NativeMessage {
  return {
    id,
    type: "synthetic",
    text: `${source} finished`,
    description: `${source} run`,
    metadata: source === "shell"
      ? { source: "shell", shellID: "sh_1", jobID: "job_1", state: "exited" }
      : {
        source: "subagent",
        agent: "general",
        childID: "ses_child",
        state: "completed",
      },
    time: { created },
  };
}

function idleMsg(id: string, created: number): NativeMessage {
  return { id, type: "idle", outcome: "succeeded", time: { created } };
}

Deno.test("2.453a V2 pure helpers: turnTerminalSQL, assistantTurnSettled, isTurnSettledByFollower, newestTurnRawLimit, shouldExpandNewestTurnPage, buildSettledTurnHeader", () => {
  const sql = turnTerminalSQL();
  assert(sql.includes("t.type='idle'"));
  assert(sql.includes("t.type='user'"));
  assert(sql.includes("$.syntheticSource"));

  const completedAssistant = assistantMsg("a1", 10, 20) as Extract<
    NativeMessage,
    { type: "assistant" }
  >;
  const streamingAssistant = assistantMsg("a2", 30) as Extract<
    NativeMessage,
    { type: "assistant" }
  >;
  assertEquals(
    assistantTurnSettled(completedAssistant, { turnSettled: true }),
    true,
  );
  assertEquals(
    assistantTurnSettled(completedAssistant, { turnSettled: false }),
    false,
  );
  assertEquals(
    assistantTurnSettled(streamingAssistant, { turnSettled: true }),
    false,
  );
  assertEquals(
    assistantTurnSettled(streamingAssistant, {
      turnSettled: true,
      terminal: true,
    }),
    true,
  );
  assertEquals(
    assistantTurnSettled(
      {
        ...completedAssistant,
        retry: {
          attempt: 1,
          at: 25,
          error: { type: "APIError", message: "rate limit" },
        },
      },
      { turnSettled: true },
    ),
    false,
  );

  // isTurnSettledByFollower
  assertEquals(
    isTurnSettledByFollower(
      [
        { id: "u1", type: "user", seq: 1 },
        { id: "a1", type: "assistant", seq: 2 },
        { id: "s1", type: "synthetic", syntheticSource: "shell", seq: 3 },
      ],
      "u1",
      2,
    ),
    true,
  );
  assertEquals(
    isTurnSettledByFollower(
      [
        { id: "u1", type: "user", seq: 1 },
        { id: "a1", type: "assistant", seq: 2 },
        { id: "s1", type: "synthetic", seq: 3 },
      ],
      "u1",
      2,
    ),
    false,
  );
  assertEquals(
    isTurnSettledByFollower(
      [
        { id: "u1", type: "user", seq: 1 },
        { id: "a1", type: "assistant", seq: 2 },
        { id: "i1", type: "idle", seq: 3 },
      ],
      "u1",
      2,
    ),
    true,
  );

  // shouldExpandNewestTurnPage
  assertEquals(
    shouldExpandNewestTurnPage([
      { type: "user" },
      { type: "assistant" },
    ]),
    false,
  );
  assertEquals(
    shouldExpandNewestTurnPage([{ type: "idle" }, { type: "idle" }]),
    false,
  );
  assertEquals(
    shouldExpandNewestTurnPage([{ type: "assistant" }, { type: "idle" }]),
    true,
  );
  assertEquals(
    shouldExpandNewestTurnPage([
      { type: "synthetic", syntheticSource: "shell" },
    ]),
    true,
  );

  // newestTurnRawLimit
  assertEquals(
    newestTurnRawLimit(
      Array.from({ length: 8 }, (_, i) => ({
        id: `a${i}`,
        type: "assistant" as const,
      })),
    ),
    MESSAGE_PAGE_SIZE,
  );
  const thirtyFiveTurn = [
    ...Array.from({ length: 20 }, (_, i) => ({
      id: `old_${i}`,
      type: i % 5 === 0 ? ("user" as const) : ("assistant" as const),
    })),
    { id: "u_new", type: "user" as const },
    ...Array.from({ length: 15 }, (_, i) => ({
      id: `a1_${i}`,
      type: "assistant" as const,
    })),
    {
      id: "syn_shell",
      type: "synthetic" as const,
      syntheticSource: "shell" as const,
    },
    ...Array.from({ length: 17 }, (_, i) => ({
      id: `a2_${i}`,
      type: "assistant" as const,
    })),
    { id: "idle_new", type: "idle" as const },
  ];
  assertEquals(newestTurnRawLimit(thirtyFiveTurn), 35);
  assertEquals(
    newestTurnRawLimit(
      Array.from({ length: 120 }, (_, i) => ({
        id: `a_${i}`,
        type: "assistant" as const,
      })),
    ),
    MAX_NEWEST_TURN_ROWS,
  );
  assertEquals(
    newestTurnRawLimit(
      Array.from({ length: 25 }, (_, i) => ({
        id: `sys_${i}`,
        type: "system" as const,
      })),
    ),
    MESSAGE_PAGE_SIZE,
  );

  // buildSettledTurnHeader
  const mappedRunning = mapMessage(completedAssistant, sid, {
    order: 2,
    replyTo: "u1",
  });
  assert(mappedRunning.role === "assistant");
  assertEquals(mappedRunning.runStatus?.state, "running");
  const settled = buildSettledTurnHeader(mappedRunning, "u1", 99);
  assert(settled);
  assertEquals(settled.parts, []);
  assertEquals(settled.runStatus, { turnID: "u1", at: 20, state: "done" });
  assertEquals(buildSettledTurnHeader(settled, "u1", 100), undefined);
  const mappedStreaming = mapMessage(streamingAssistant, sid, {
    order: 3,
    replyTo: "u1",
  });
  assert(mappedStreaming.role === "assistant");
  assertEquals(buildSettledTurnHeader(mappedStreaming, "u1", 100), undefined);
});

for (const source of ["shell", "subagent"] as const) {
  Deno.test(`V2 digest #turnTerminal marks Turn 1 final:true when followed by synthetic(${source}) with no intervening idle`, async () => {
    const db = new DatabaseSync(":memory:");
    const deltas: Parameters<V2DigestStorage["write"]>[1][] = [];
    for (const migration of opencodeV2DigestMigrations.migrations) {
      db.exec(await Deno.readTextFile(migration.sql));
    }
    const baseRows: NativeMessage[] = [
      userMsg("msg_u1", 10),
      assistantMsg("msg_a1", 20, 30),
      syntheticAnchor(`msg_syn_${source}`, source, 40),
      assistantMsg("msg_a2", 50, 60),
    ];
    let currentRows = baseRows;
    const api = {
      session: {
        get: () =>
          Promise.resolve({
            id: "ses_2453a",
            projectID: "p",
            location: { directory: "/repo" },
            time: { created: 1, updated: currentRows.length * 10 },
          }),
      },
      message: {
        list: () =>
          Promise.resolve({
            data: [...currentRows].reverse(),
            cursor: {},
          }),
      },
    };
    const client = {
      service: { pid: 1 },
      read: <T>(run: (value: unknown) => Promise<T>) => run(api),
    } as unknown as V2Client;
    const sink = new OpencodeV2TranscriptDigestSink(
      cfg().digest,
      {
        sql: db,
        read: () => undefined,
        turn: () => undefined,
        known: () => [],
        transaction: (run) => run(),
        write: (_metadata, delta) => {
          deltas.push(delta);
        },
        publish() {},
        diagnostic(_id, error) {
          throw error;
        },
      },
      {},
      {
        prepare: () => Promise.resolve({ client }),
        native: () => undefined,
        check: (signal) => signal.throwIfAborted(),
      },
    );
    try {
      // Phase 1: Turn 1 followed by synthetic(shell|subagent) + Turn 2 (no idle yet).
      await sink.step(
        {
          sessionID: sid,
          provider: sink.identity,
          updated: 40,
          revision: 1,
        },
        { rows: 50, until: Infinity },
        new AbortController().signal,
      );
      const beforeIdle = deltas.at(-1)!;
      const u1Before = beforeIdle.turns.upsert.msg_u1;
      const synBefore = beforeIdle.turns.upsert[`msg_syn_${source}`];
      assert(u1Before?.state === "known");
      assert(synBefore?.state === "known");
      assertEquals(u1Before.final, true);
      assertEquals(synBefore.final, false);

      // Phase 2: idle arrives after Turn 2 -> both turns are final: true.
      currentRows = [...baseRows, idleMsg("msg_idle", 70)];
      sink.invalidate(sid, 2);
      await sink.step(
        {
          sessionID: sid,
          provider: sink.identity,
          updated: 70,
          revision: 2,
        },
        { rows: 50, until: Infinity },
        new AbortController().signal,
      );
      const afterIdle = deltas.at(-1)!;
      const u1After = afterIdle.turns.upsert.msg_u1;
      const synAfter = afterIdle.turns.upsert[`msg_syn_${source}`];
      assert(u1After?.state === "known");
      assert(synAfter?.state === "known");
      assertEquals(u1After.final, true);
      assertEquals(synAfter.final, true);
    } finally {
      sink.close();
      db.close();
    }
  });
}

Deno.test("V2 factsFrom and sqlFacts settle Turn 1 runStatus to done when superseded by synthetic(shell) with no idle, while active Turn 2 stays running", async () => {
  const rows: NativeMessage[] = [
    userMsg("msg_u1", 10),
    assistantMsg("msg_a1", 20, 30),
    syntheticAnchor("msg_syn_shell", "shell", 40),
    assistantMsg("msg_a2", 50),
  ];

  // 1. Scanned path (`factsFrom`).
  const scanned = factsFrom(
    rows.map((r, i) => scalarMessage(r, i + 1)),
    rows.map((r) => r.id),
  );
  assertEquals(scanned.contexts.msg_a1.turnSettled, true);
  assertEquals(scanned.contexts.msg_a2.turnSettled, undefined);
  assertEquals(nativeRunStatus(rows[1], scanned.contexts.msg_a1), {
    turnID: "msg_u1",
    at: 30,
    state: "done",
  });
  assertEquals(nativeRunStatus(rows[3], scanned.contexts.msg_a2), {
    turnID: "msg_syn_shell",
    at: 50,
    state: "running",
  });

  const projected = replayTranscript([]);
  projected.reset(
    rows.map((r) =>
      presentedMessage(mapMessage(r, sid, scanned.contexts[r.id]))
    ),
  );
  assertEquals(
    projected.state.repliesByID["reply:msg_u1"].runStatus?.state,
    "done",
  );
  assertEquals(
    projected.state.repliesByID["reply:msg_syn_shell"].runStatus?.state,
    "running",
  );

  // 2. SQL path (`sqlFacts`).
  const root = await Deno.makeTempDir();
  const db = new DatabaseSync(`${root}/native.db`);
  try {
    db.exec(`
      CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);
      CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,call_id TEXT,data TEXT);
      CREATE INDEX headers ON session_message(session_id,type,seq);
    `);
    const put = db.prepare(
      "INSERT INTO session_message VALUES (?,'ses_2453a',?,?,?,?)",
    );
    put.run("msg_u1", "user", 1, 10, JSON.stringify({ text: "prompt" }));
    put.run(
      "msg_a1",
      "assistant",
      2,
      20,
      JSON.stringify({
        agent: "build",
        model: { providerID: "fake", id: "model" },
        time: { created: 20, completed: 30 },
      }),
    );
    put.run(
      "msg_syn_shell",
      "synthetic",
      3,
      40,
      JSON.stringify({
        text: "shell finished",
        metadata: { source: "shell", shellID: "sh_1", state: "exited" },
      }),
    );
    put.run(
      "msg_a2",
      "assistant",
      4,
      50,
      JSON.stringify({
        agent: "build",
        model: { providerID: "fake", id: "model" },
        time: { created: 50 },
      }),
    );
    const messages = new Messages(() => {
      throw new Error("API must not be read");
    });
    const reads = new TranscriptReads(messages, () => db);
    const sqlFacts = reads.sqlFacts({
      sessionID: sid,
      messages: rows.map((r) => r.id),
    })!;
    assertEquals(sqlFacts.contexts.msg_a1.turnSettled, true);
    assertEquals(sqlFacts.contexts.msg_a2.turnSettled, undefined);
    assertEquals(
      nativeRunStatus(rows[1], sqlFacts.contexts.msg_a1)?.state,
      "done",
    );
    assertEquals(
      nativeRunStatus(rows[3], sqlFacts.contexts.msg_a2)?.state,
      "running",
    );
  } finally {
    db.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("V2 live synthetic(shell) anchor settles previous completed openTurn runStatus to done without reload", async () => {
  const events: ContentOp[] = [];
  const rawSession = {
    id: "ses_2453a",
    projectID: "proj",
    location: { directory: "/proj" },
    time: { created: 1, updated: 3 },
  };
  const initialRows = [userMsg("msg_u1", 10), assistantMsg("msg_a1", 20, 30)];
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
    const initial = await transcript.page(sid);
    const projection = replayTranscript([]);
    projection.reset(initial.items);
    assertEquals(
      projection.state.repliesByID["reply:msg_u1"].runStatus?.state,
      "running",
    );

    events.length = 0;
    await transcript.event({
      id: "evt_syn_shell",
      type: "session.synthetic",
      created: 40,
      durable: { aggregateID: "ses_2453a", seq: 3 },
      data: {
        sessionID: "ses_2453a",
        text: "shell finished",
        description: "Run checks",
        metadata: { source: "shell", shellID: "sh_1", state: "exited" },
      },
    });
    await transcript.event({
      id: "evt_step_2",
      type: "session.step.started",
      created: 50,
      durable: { aggregateID: "ses_2453a", seq: 4 },
      data: {
        sessionID: "ses_2453a",
        assistantMessageID: "msg_a2_live",
        agent: "build",
        model: { providerID: "fake", id: "model" },
        started: 50,
      },
    });

    for (const op of events) projection.apply(op);
    assertEquals(
      projection.state.repliesByID["reply:msg_u1"].runStatus?.state,
      "done",
      "superseding live synthetic(shell) anchor must settle Turn 1 immediately",
    );
    assertEquals(
      projection.state.repliesByID["reply:msg_syn_shell"].runStatus?.state,
      "running",
    );
  } finally {
    await transcript.stop();
  }
});

Deno.test("V2 newest listMessages returns full 35-row prompted turn across synthetic(shell) continuation atomically while explicit before paging stays 10", async () => {
  const olderRows: NativeMessage[] = [];
  for (let i = 1; i <= 20; i++) {
    olderRows.push(
      i % 5 === 1
        ? userMsg(`msg_old_${i}`, i * 10)
        : assistantMsg(`msg_old_${i}`, i * 10, i * 10 + 5),
    );
  }
  const newestTurn: NativeMessage[] = [
    userMsg("msg_u_new", 300),
    ...Array.from(
      { length: 15 },
      (_, i) => assistantMsg(`msg_t1_${i + 1}`, 310 + i * 10, 315 + i * 10),
    ),
    syntheticAnchor("msg_syn_mid", "shell", 500),
    ...Array.from(
      { length: 17 },
      (_, i) => assistantMsg(`msg_t2_${i + 1}`, 510 + i * 10, 515 + i * 10),
    ),
    idleMsg("msg_idle_new", 700),
  ];
  assertEquals(newestTurn.length, 35);
  const allRows = [...olderRows, ...newestTurn];
  const rawSession = {
    id: "ses_2453a",
    projectID: "proj",
    location: { directory: "/proj" },
    time: { created: 1, updated: 700 },
  };
  const api = {
    session: {
      inbox: { list: () => Promise.resolve([]) },
      get: () => Promise.resolve(rawSession),
    },
    message: {
      list: (input: { limit: number; cursor?: string }) => {
        const desc = [...allRows].reverse();
        let start = 0;
        if (input.cursor) {
          const decoded = JSON.parse(
            atob(input.cursor.replaceAll("-", "+").replaceAll("_", "/")),
          ) as { id: string };
          const idx = desc.findIndex((m) => m.id === decoded.id);
          start = idx >= 0 ? idx + 1 : desc.length;
        }
        const slice = desc.slice(start, start + input.limit);
        const hasMore = start + slice.length < desc.length;
        return Promise.resolve({
          data: slice,
          cursor: hasMore && slice.length
            ? { next: nativeCursor(slice.at(-1)!.id) }
            : {},
        });
      },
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
    content() {},
    diagnostic: (error) => {
      throw error;
    },
    invalidated() {},
    facts: (input) =>
      Promise.resolve(
        factsFrom(
          allRows.map((r, i) => scalarMessage(r, i + 1)),
          input.messages,
        ),
      ),
  });
  transcript.subscriptions(sid, 1);
  try {
    // Seed 5 retained permission records inside the newest turn.
    for (let i = 1; i <= 5; i++) {
      await transcript.requests.put({
        sessionID: sid,
        id: `perm-${i}`,
        outcome: {
          id: `request:perm-${i}`,
          sessionID: sid,
          role: "context",
          time: { created: 312 + i * 10 },
          parts: [],
        },
        position: { after: null, rank: 0, basis: "clock" },
      });
    }

    // Newest page returns the entire 35-row newest turn + 5 retained permissions atomically!
    const newestPage = await transcript.page(sid);
    assertEquals(newestPage.items.length, 40);
    assertEquals(newestPage.items[0].id, "msg_u_new");
    assertEquals(newestPage.items.at(-1)?.id, "msg_idle_new");
    assert(newestPage.items.some((m) => m.id === "msg_syn_mid"));
    assertEquals(
      newestPage.items.filter((m) => m.id.startsWith("request:perm-")).length,
      5,
    );
    const t1Last = newestPage.items.find((m) => m.id === "msg_t1_15");
    assertEquals(
      t1Last?.role === "assistant" ? t1Last.runStatus?.state : undefined,
      "done",
      "Turn 1 rows before synthetic(shell) must report runStatus done",
    );
    assert(newestPage.older, "older cursor must remain available for history");

    // Explicit `before` paging remains strictly MESSAGE_PAGE_SIZE (10) with zero gaps/duplicates.
    const older1 = await transcript.page(sid, newestPage.older!);
    assertEquals(older1.items.length, MESSAGE_PAGE_SIZE);
    assertEquals(older1.items[0].id, "msg_old_11");
    assertEquals(older1.items.at(-1)?.id, "msg_old_20");
    assert(older1.older);

    const older2 = await transcript.page(sid, older1.older!);
    assertEquals(older2.items.length, MESSAGE_PAGE_SIZE);
    assertEquals(older2.items[0].id, "msg_old_1");
    assertEquals(older2.items.at(-1)?.id, "msg_old_10");
    assertEquals(older2.older, null);
  } finally {
    await transcript.stop();
  }
});

Deno.test("Addendum 1 pure helpers: resolveNativePageLimit and shouldReplaceLastTurnAssistant", () => {
  assertEquals(resolveNativePageLimit(undefined), MESSAGE_PAGE_SIZE);
  assertEquals(
    resolveNativePageLimit({ reuse: false, nativeLimit: 95 }),
    MESSAGE_PAGE_SIZE,
  );
  assertEquals(resolveNativePageLimit({ reuse: true }), MESSAGE_PAGE_SIZE);
  assertEquals(
    resolveNativePageLimit({ reuse: true, nativeLimit: 95 }),
    95,
  );
  assertEquals(
    resolveNativePageLimit({ reuse: true, nativeLimit: 250 }),
    MAX_NEWEST_TURN_ROWS,
  );

  const olderMsg = mapMessage(assistantMsg("msg_a1", 10, 20), sid, {
    order: 2,
    replyTo: "msg_u1",
  });
  const newerMsg = mapMessage(assistantMsg("msg_a2", 30, 40), sid, {
    order: 3,
    replyTo: "msg_u1",
  });
  assert(olderMsg.role === "assistant" && newerMsg.role === "assistant");
  assertEquals(shouldReplaceLastTurnAssistant(undefined, olderMsg), true);
  assertEquals(shouldReplaceLastTurnAssistant(olderMsg, newerMsg), true);
  assertEquals(shouldReplaceLastTurnAssistant(newerMsg, newerMsg), true);
  assertEquals(shouldReplaceLastTurnAssistant(newerMsg, olderMsg), false);
});

for (const cursorMode of ["anchored", "opaque"] as const) {
  Deno.test(`Addendum 1: expanded newest-turn overflow (95 native + 10 retained) drains every older cursor without gaps or duplicates (${cursorMode})`, async () => {
    const olderRows: NativeMessage[] = [];
    for (let i = 1; i <= 15; i++) {
      olderRows.push(
        i % 5 === 1
          ? userMsg(`msg_old_${String(i).padStart(2, "0")}`, i * 10)
          : assistantMsg(
            `msg_old_${String(i).padStart(2, "0")}`,
            i * 10,
            i * 10 + 5,
          ),
      );
    }
    const newestTurn: NativeMessage[] = [
      userMsg("msg_new_00", 1000),
      ...Array.from(
        { length: 94 },
        (_, i) =>
          assistantMsg(
            `msg_new_${String(i + 1).padStart(2, "0")}`,
            1010 + i * 10,
            1015 + i * 10,
          ),
      ),
    ];
    assertEquals(newestTurn.length, 95);
    const allRows = [...olderRows, ...newestTurn];
    const rawSession = {
      id: "ses_2453a",
      projectID: "proj",
      location: { directory: "/proj" },
      time: { created: 1, updated: 3000 },
    };
    const api = {
      session: {
        inbox: { list: () => Promise.resolve([]) },
        get: () => Promise.resolve(rawSession),
      },
      message: {
        list: (input: { limit: number; cursor?: string }) => {
          const desc = [...allRows].reverse();
          let start = 0;
          if (input.cursor) {
            if (cursorMode === "anchored") {
              const decoded = JSON.parse(
                atob(input.cursor.replaceAll("-", "+").replaceAll("_", "/")),
              ) as { id: string };
              const idx = desc.findIndex((m) => m.id === decoded.id);
              start = idx >= 0 ? idx + 1 : desc.length;
            } else {
              start = Number(input.cursor.replace(/^opaque:/, ""));
            }
          }
          const slice = desc.slice(start, start + input.limit);
          const hasMore = start + slice.length < desc.length;
          return Promise.resolve({
            data: slice,
            cursor: hasMore && slice.length
              ? {
                next: cursorMode === "anchored"
                  ? nativeCursor(slice.at(-1)!.id)
                  : `opaque:${start + slice.length}`,
              }
              : {},
          });
        },
      },
    };
    const client = {
      service: {
        endpoint: { url: "http://fixture" },
        pid: 1,
        version: "2.2.6",
      },
      signal: new AbortController().signal,
      read: <T>(fn: (api: unknown) => Promise<T>) => fn(api),
    } as unknown as V2Client;
    const transcript = legacyTranscriptFixture({
      publication: testPublication(),
      client: () => client,
      policy,
      content() {},
      diagnostic: (error) => {
        throw error;
      },
      invalidated() {},
      facts: (input) =>
        Promise.resolve(
          factsFrom(
            allRows.map((r, i) => scalarMessage(r, i + 1)),
            input.messages,
          ),
        ),
    });
    transcript.subscriptions(sid, 1);
    try {
      // Seed 10 retained records inside the 95-row newest turn -> 105 candidates > 100!
      const retainedIDs: { id: string; created: number }[] = [];
      for (let i = 1; i <= 10; i++) {
        const created = 1505 + i * 10;
        const reqID = `request:perm-${String(i).padStart(2, "0")}`;
        retainedIDs.push({ id: reqID, created });
        await transcript.requests.put({
          sessionID: sid,
          id: `perm-${String(i).padStart(2, "0")}`,
          outcome: {
            id: reqID,
            sessionID: sid,
            role: "context",
            time: { created },
            parts: [],
          },
          position: { after: null, rank: 0, basis: "clock" },
        });
      }

      const pages: string[][] = [];
      let before: string | undefined;
      let guard = 0;
      do {
        const page = await transcript.page(sid, before);
        pages.push(page.items.map((m) => m.id));
        before = page.older ?? undefined;
        guard++;
        assert(guard <= 20, "pagination loop did not terminate");
      } while (before);

      // First page capped at MAX_NEWEST_TURN_ROWS (100); remaining pages <= MESSAGE_PAGE_SIZE (10).
      assertEquals(pages[0].length, MAX_NEWEST_TURN_ROWS);
      for (let i = 1; i < pages.length; i++) {
        assert(
          pages[i].length <= MESSAGE_PAGE_SIZE,
          `older page ${i} exceeded MESSAGE_PAGE_SIZE: ${pages[i].length}`,
        );
      }

      // Concatenate oldest -> newest across all pages and compare to exact expected timeline!
      const actualOrdered = pages.slice().reverse().flat();
      const expectedOrdered = [
        ...allRows.map((m) => ({ id: m.id, created: m.time.created })),
        ...retainedIDs,
      ].sort((a, b) =>
        (a.created - b.created) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      ).map((x) => x.id);

      assertEquals(actualOrdered.length, expectedOrdered.length);
      assertEquals(new Set(actualOrdered).size, expectedOrdered.length);
      assertEquals(actualOrdered, expectedOrdered);
    } finally {
      await transcript.stop();
    }
  });
}

Deno.test("Addendum 1: older-page read does not regress lastTurnAssistant, and in-flight #live assistant settles cleanly on step.ended after superseding anchor", async () => {
  const events: ContentOp[] = [];
  const rawSession = {
    id: "ses_2453a",
    projectID: "proj",
    location: { directory: "/proj" },
    time: { created: 1, updated: 500 },
  };
  const olderTurnRows = Array.from(
    { length: 10 },
    (_, i) =>
      i === 0
        ? userMsg("msg_old_u", 10)
        : assistantMsg(`msg_old_a${i}`, 20 + i * 10, 25 + i * 10),
  );
  const currentTurnRows = [
    userMsg("msg_u1", 200),
    ...Array.from(
      { length: 12 },
      (_, i) => assistantMsg(`msg_a${i + 1}`, 210 + i * 10, 215 + i * 10),
    ),
  ];
  const allRows = [...olderTurnRows, ...currentTurnRows];
  const api = {
    session: {
      inbox: { list: () => Promise.resolve([]) },
      get: () => Promise.resolve(rawSession),
    },
    message: {
      list: (input: { limit: number; cursor?: string }) => {
        const desc = [...allRows].reverse();
        let start = 0;
        if (input.cursor) {
          const decoded = JSON.parse(
            atob(input.cursor.replaceAll("-", "+").replaceAll("_", "/")),
          ) as { id: string };
          const idx = desc.findIndex((m) => m.id === decoded.id);
          start = idx >= 0 ? idx + 1 : desc.length;
        }
        const slice = desc.slice(start, start + input.limit);
        const hasMore = start + slice.length < desc.length;
        return Promise.resolve({
          data: slice,
          cursor: hasMore && slice.length
            ? { next: nativeCursor(slice.at(-1)!.id) }
            : {},
        });
      },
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
          allRows.map((r, i) => scalarMessage(r, i + 1)),
          input.messages,
        ),
      ),
  });
  transcript.subscriptions(sid, 1);
  try {
    // 1. Load newest page (seeds lastTurnAssistant = msg_a12), then load older page.
    const newestPage = await transcript.page(sid);
    assertEquals(newestPage.items.at(-1)?.id, "msg_a12");
    assert(newestPage.older);
    await transcript.page(sid, newestPage.older!);

    // Superseding synthetic(shell) after older-page read must still settle msg_a12!
    events.length = 0;
    await transcript.event({
      id: "evt_syn_after_older",
      type: "session.synthetic",
      created: 390,
      durable: { aggregateID: "ses_2453a", seq: 23 },
      data: {
        sessionID: "ses_2453a",
        text: "first shell finished",
        description: "Run checks",
        metadata: { source: "shell", shellID: "sh_1", state: "exited" },
      },
    });
    const settledAfterOlder = events.find((op) =>
      op.op === "message.upsert" && op.message.id === "msg_a12"
    );
    assert(
      settledAfterOlder && settledAfterOlder.op === "message.upsert" &&
        settledAfterOlder.message.role === "assistant",
      "older-page read must not overwrite lastTurnAssistant for the open turn",
    );
    assertEquals(settledAfterOlder.message.runStatus?.state, "done");

    // 2. Now start an in-flight live assistant step (msg_a13) for msg_syn_after_older,
    //    and let a superseding synthetic(shell) anchor arrive BEFORE msg_a13 finishes!
    events.length = 0;
    await transcript.event({
      id: "evt_step_13",
      type: "session.step.started",
      created: 400,
      durable: { aggregateID: "ses_2453a", seq: 24 },
      data: {
        sessionID: "ses_2453a",
        assistantMessageID: "msg_a13",
        agent: "build",
        model: { providerID: "fake", id: "model" },
        started: 400,
      },
    });
    const projection = replayTranscript([]);
    projection.reset(newestPage.items);
    for (const op of events) projection.apply(op);
    assertEquals(
      projection.state.repliesByID["reply:msg_syn_after_older"].runStatus
        ?.state,
      "running",
    );

    // Superseding synthetic(shell) arrives while msg_a13 is still in #live:
    // must NOT publish premature "done" while msg_a13 is still streaming!
    events.length = 0;
    await transcript.event({
      id: "evt_syn_mid_flight",
      type: "session.synthetic",
      created: 410,
      durable: { aggregateID: "ses_2453a", seq: 25 },
      data: {
        sessionID: "ses_2453a",
        text: "shell finished",
        description: "Run checks",
        metadata: { source: "shell", shellID: "sh_2", state: "exited" },
      },
    });
    const prematureDone = events.find((op) =>
      op.op === "message.upsert" &&
      op.message.id === "msg_a13" &&
      op.message.role === "assistant" &&
      op.message.runStatus?.state === "done"
    );
    assertEquals(
      prematureDone,
      undefined,
      "in-flight live assistant must not publish done before session.step.ended",
    );
    for (const op of events) projection.apply(op);

    // When session.step.ended arrives for msg_a13, it must publish runStatus: done!
    events.length = 0;
    await transcript.event({
      id: "evt_step_13_end",
      type: "session.step.ended",
      created: 420,
      durable: { aggregateID: "ses_2453a", seq: 26 },
      data: {
        sessionID: "ses_2453a",
        assistantMessageID: "msg_a13",
        finish: "stop",
      },
    });
    const settledEnd = events.find((op) =>
      op.op === "message.upsert" && op.message.id === "msg_a13"
    );
    assert(
      settledEnd && settledEnd.op === "message.upsert" &&
        settledEnd.message.role === "assistant",
    );
    assertEquals(settledEnd.message.runStatus, {
      turnID: "msg_syn_after_older",
      at: 420,
      state: "done",
    });
    for (const op of events) projection.apply(op);
    assertEquals(
      projection.state.repliesByID["reply:msg_syn_after_older"].runStatus
        ?.state,
      "done",
    );
  } finally {
    await transcript.stop();
  }
});
