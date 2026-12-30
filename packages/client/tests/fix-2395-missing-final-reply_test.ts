// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  AssistantMessage,
  ClientFrame,
  ContextMessage,
  Message,
  MessagePolicy,
  UserMessage,
} from "@otk/protocol";
import { supersededTranscript } from "@otk/protocol";
import { SidecarConnection } from "../connection.ts";
import {
  decideSupersededReadResolution,
  shouldFollowUpCatchup,
} from "../transcript.ts";
import { createTranscripts, type TranscriptClock } from "../transcripts.ts";
import {
  createTranscriptProjection,
  sameReplyRun,
} from "../transcript-projection.ts";
import { turnPathRowConnectionsByKey } from "../turn-path.ts";
import {
  connectRequests,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";
import type { ClientEnvironment } from "../environment.ts";

function fakeTimers() {
  let now = 0;
  let serial = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: TranscriptClock = {
    now: () => now,
    set: (run, ms) => {
      const id = ++serial;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clear: (id) => {
      timers.delete(id as number);
    },
  };
  const environment = {
    now: () => now,
    setTimeout: (run: () => void, ms?: number) =>
      clock.set(run, ms ?? 0) as unknown as ReturnType<typeof setTimeout>,
    clearTimeout: (id: ReturnType<typeof setTimeout> | undefined) => {
      if (id !== undefined) clock.clear(id);
    },
    setInterval: (_run: () => void, _ms?: number) =>
      ++serial as unknown as ReturnType<typeof setInterval>,
    clearInterval: (_id: ReturnType<typeof setInterval> | undefined) => {},
  } as unknown as ClientEnvironment;
  return {
    clock,
    environment,
    advance(ms: number) {
      now += ms;
      for (;;) {
        const due = [...timers].find(([, t]) => t.at <= now);
        if (!due) return;
        timers.delete(due[0]);
        due[1].run();
      }
    },
  };
}

const turns = async () => {
  for (let i = 0; i < 15; i++) await Promise.resolve();
};

const policy: MessagePolicy = {
  ...fixtureMessagePolicy,
  coolms: 100,
  retryms: 200,
  recoveryconcurrency: 2,
  recoverypending: 128,
  preloadms: 30,
  concurrency: 4,
};

function permRecord(
  id: string,
  order: number,
  created: number,
  sessionID = "pilot",
): ContextMessage {
  return {
    id,
    sessionID,
    role: "context",
    sourceOrder: order,
    time: { created },
    parts: [{
      id: `${id}:outcome`,
      kind: "external",
      name: "fixture/request-outcome",
      activity: {
        kindLabel: "Permission",
        summary: {
          kind: "permission",
          noun: "permission",
          plural: "permissions",
        },
        title: "Permission once",
        detail: "external_directory",
        layout: "row",
        category: "record",
        tone: "normal",
        state: {
          key: "once",
          label: "once",
          facts: { active: false, terminal: true },
        },
      },
    }],
  };
}

function milestoneRecord(
  id: string,
  order: number,
  created: number,
  sessionID = "pilot",
): ContextMessage {
  return {
    id,
    sessionID,
    role: "context",
    sourceOrder: order,
    time: { created },
    parts: [{
      id: `${id}:milestone`,
      kind: "external",
      name: "fixture/synthetic",
      activity: {
        kindLabel: "Subagent result",
        summary: {
          kind: "subagent",
          noun: "helper finished",
          plural: "helpers finished",
        },
        title: "finished",
        layout: "row",
        category: "delegation",
        tone: "normal",
        state: {
          key: "completed",
          label: "completed",
          facts: { active: false, terminal: true },
        },
      },
    }],
  };
}

function assistantMsg(
  id: string,
  replyTo: string,
  order: number,
  created: number,
  options: {
    text?: string;
    error?: { kind: string; message: string };
    interrupted?: boolean;
    sessionID?: string;
  } = {},
): AssistantMessage {
  return {
    id,
    sessionID: options.sessionID ?? "pilot",
    role: "assistant",
    replyTo,
    sourceOrder: order,
    agent: "build",
    model: { provider: "fixture", model: "scripted" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created, completed: created + 100 },
    ...(options.error ? { error: options.error } : {}),
    interrupted: !!options.interrupted,
    parts: options.text !== undefined
      ? [{
        id: `${id}:text:0`,
        kind: "text",
        synthetic: false,
        blocks: [{
          b: "paragraph",
          inline: [{ i: "text", text: options.text }],
        }],
      }]
      : [{
        id: `${id}:tool:0`,
        kind: "tool",
        call: {
          callID: `call:${id}`,
          tool: "bash",
          status: "completed",
          title: "bash",
          command: "echo ok",
          output: "ok",
          time: { start: created, end: created + 50 },
        },
      }],
  };
}

function userMsg(
  id: string,
  order: number,
  created: number,
  sessionID = "pilot",
): UserMessage {
  return {
    id,
    sessionID,
    role: "user",
    sourceOrder: order,
    time: { created },
    parts: [{
      id: `${id}:text:0`,
      kind: "text",
      synthetic: false,
      blocks: [{
        b: "paragraph",
        inline: [{ i: "text", text: "build pilot" }],
      }],
    }],
  };
}

function makeFixture() {
  const timers = fakeTimers();
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: policy });
  connection.transcriptReadOutcomes = true;
  connection.send = (frame) => {
    if (frame.t === "request") requests.push(frame);
  };
  Object.defineProperty(connection, "connected", {
    configurable: true,
    get: () => true,
  });
  connectRequests(connection.rpc);
  connection.subscribe = () => {};
  const owner = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
    clock: timers.clock,
    environment: timers.environment,
    idlePrefetchMs: 1500,
  });
  return {
    owner,
    requests,
    connection,
    timers,
    stop() {
      owner.stop();
      connection.rpc.close();
    },
  };
}

Deno.test("decideSupersededReadResolution schedules recovery when populated transcript still needs continuity", () => {
  assertEquals(
    decideSupersededReadResolution({
      witnessAdvanced: false,
      loading: true,
      hasContentOrBaseline: true,
      needsRecovery: true,
    }),
    { kind: "schedule-recovery" },
  );
  assertEquals(
    decideSupersededReadResolution({
      witnessAdvanced: false,
      loading: false,
      loadingNewer: true,
      hasContentOrBaseline: true,
      needsRecovery: true,
    }),
    { kind: "schedule-recovery" },
  );
  assertEquals(
    decideSupersededReadResolution({
      witnessAdvanced: false,
      loading: false,
      loadingNewer: true,
      hasContentOrBaseline: true,
      needsRecovery: false,
    }),
    { kind: "clear-loading-retained" },
  );
  assertEquals(
    decideSupersededReadResolution({
      witnessAdvanced: false,
      loading: false,
      loadingNewer: false,
      hasContentOrBaseline: true,
      needsRecovery: false,
    }),
    { kind: "noop" },
  );
});

Deno.test("shouldFollowUpCatchup promotes an on-screen prefetch that settled still behind unchanged head without looping catchup", () => {
  const head = { clock: { epoch: "e1", seq: 176 } };
  assertEquals(
    shouldFollowUpCatchup({
      behind: true,
      temperature: "screen",
      fetching: false,
      missing: false,
      cause: "prefetch",
      serverHead: head,
      headAtStart: head,
    }),
    true,
  );
  assertEquals(
    shouldFollowUpCatchup({
      behind: true,
      temperature: "screen",
      fetching: false,
      missing: false,
      cause: "catchup",
      serverHead: head,
      headAtStart: head,
    }),
    false,
  );
});

Deno.test("sameReplyRun distinguishes shifted ordinal keys from the same logical reply run", () => {
  assertEquals(sameReplyRun(undefined, ["m1"]), false);
  assertEquals(sameReplyRun({ messageIDs: ["m_late"] }, ["m_early"]), false);
  assertEquals(sameReplyRun({ messageIDs: ["m1", "m2"] }, ["m2"]), true);
});

Deno.test("repeated superseded recovery read on populated transcript schedules backed-off recovery and delivers final reply instead of freezing at permission interval", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const prompt = userMsg("msg_u1", 4144, 100);
  const mid = assistantMsg("msg_a3", "msg_u1", 4177, 200, {
    text: "These titles read like a storyboard",
  });
  const perms = Array.from(
    { length: 12 },
    (_, i) => permRecord(`request:per_${i}`, 4185.5 + i * 4, 210 + i),
  );
  const nextStep = assistantMsg("msg_a4", "msg_u1", 4233, 300);
  const lastPerm = permRecord("request:per_12", 4239.5, 350);
  const finalReply = assistantMsg("msg_a5", "msg_u1", 4243, 400, {
    text: "You already had the first episode in that folder.",
  });

  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    // Initial baseline ends right after the 12th permission (4230.5).
    const initialMessages = [prompt, mid, ...perms];
    while (f.requests.length) {
      const req = f.requests.shift()!;
      const before = (req.params as { before?: string }).before;
      replyRequest(
        f.connection.rpc,
        req,
        fixturePage("pilot", initialMessages, before, undefined, {
          epoch: "e1",
          seq: 140,
        }),
      );
      await turns();
    }

    const tr = f.owner.get(pilot)!;
    assertEquals(tr.state.messageIDs.at(-1), "request:per_11");

    // Invalidation arrives after the turn advances to seq 176 (final reply).
    f.owner.receive("server", {
      t: "transcript.invalidated",
      sessionID: "pilot",
      version: { generation: 0, revision: 2 },
    }, true);
    await turns();

    const req1 = f.requests.shift();
    assert(req1, "invalidation must start recovery read");
    const supersededAt176 = supersededTranscript({
      owner: { sessionID: "pilot" },
      version: { generation: 0, revision: 2 },
      clock: { epoch: "e1", seq: 176 },
    });
    // First recovery read hits capture-overflow -> superseded at seq 176 -> schedules resync.
    replyRequest(f.connection.rpc, req1, supersededAt176);
    await turns();

    const req2 = f.requests.shift();
    assert(req2, "advanced witness must schedule resync read");
    // Second read ALSO hits race at the SAME seq 176 while accepted projection is still seq 140.
    replyRequest(f.connection.rpc, req2, supersededAt176);
    await turns();

    // Must NOT lie continuity="ready" and abandon recovery while frozen at per_11!
    assertEquals(tr.state.continuity, "missing");
    assertEquals(tr.state.loading, false);
    assertEquals(tr.state.loadingNewer, false);
    assertEquals(f.requests.length, 0, "must back off rather than tight-loop");

    // Backoff timer fires and recovers the final reply.
    f.timers.advance(200);
    await turns();
    const req3 = f.requests.shift();
    assert(req3, "backed-off recovery read must fire");
    replyRequest(
      f.connection.rpc,
      req3,
      {
        ...fixturePage(
          "pilot",
          [prompt, mid, ...perms, nextStep, lastPerm, finalReply],
          undefined,
          undefined,
          { epoch: "e1", seq: 176 },
        ),
        version: { generation: 0, revision: 2 },
      },
    );
    await turns();

    assertEquals(tr.state.continuity, "ready");
    assert(tr.state.messagesByID["msg_a5"], "final reply must be present");
    const keys = tr.state.turnPathCollapse.keys;
    assertEquals(keys.at(-1), "reply:msg_u1");
    const unified = tr.state.repliesByID["reply:msg_u1"];
    assert(unified, "single reply run must own the turn");
    assert(unified.messageIDs.includes("request:per_0"));
    assert(unified.messageIDs.includes("request:per_11"));
    assert(unified.messageIDs.includes("request:per_12"));
    assertEquals(unified.messageIDs.at(-1), "msg_a5");
  } finally {
    f.stop();
  }
});

Deno.test("superseded catchup read with keepPaintedCatchup schedules recovery instead of stranding loadingNewer", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const other = { sidecarId: "server", sessionID: "other" };
  const prompt = userMsg("msg_u1", 4144, 100);
  const perm = permRecord("request:per_11", 4230.5, 210);
  const finalReply = assistantMsg("msg_a5", "msg_u1", 4243, 400, {
    text: "Final answer",
  });

  try {
    f.owner.setDemand({ sessions: [pilot, other], selected: pilot });
    await turns();
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      fixturePage("pilot", [prompt, perm], undefined, undefined, {
        epoch: "e1",
        seq: 140,
      }),
    );
    await turns();

    // Switch away so pilot is warm; server sends content.head for seq 176.
    f.owner.setDemand({ sessions: [pilot, other], selected: other });
    await turns();
    if (f.requests.length) {
      replyRequest(
        f.connection.rpc,
        f.requests.shift()!,
        fixturePage("other", [], undefined, undefined, { epoch: "e2", seq: 1 }),
      );
      await turns();
    }
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 176 },
      messageID: "msg_a5",
    }, true);
    await turns();

    // Switch back to pilot -> triggers catchup read (loading=false, loadingNewer=true).
    f.owner.setDemand({ sessions: [pilot, other], selected: pilot });
    await turns();
    const tr = f.owner.get(pilot)!;
    assertEquals(tr.state.loading, false);
    assertEquals(tr.state.loadingNewer, true);

    const catchupReq = f.requests.shift();
    assert(catchupReq);
    // Catchup returns superseded with unchanged witness (same version/clock as accepted baseline).
    replyRequest(
      f.connection.rpc,
      catchupReq,
      supersededTranscript({
        owner: { sessionID: "pilot" },
        version: { generation: 0, revision: 0 },
        clock: { epoch: "e1", seq: 140 },
      }),
    );
    await turns();

    // Must not strand loadingNewer=true with no scheduled recovery.
    assertEquals(tr.state.loadingNewer, false);
    assertEquals(tr.state.continuity, "missing");

    f.timers.advance(200);
    await turns();
    const retryReq = f.requests.shift();
    assert(retryReq, "superseded catchup while behind must schedule recovery");
    replyRequest(
      f.connection.rpc,
      retryReq,
      fixturePage("pilot", [prompt, perm, finalReply], undefined, undefined, {
        epoch: "e1",
        seq: 176,
      }),
    );
    await turns();

    assertEquals(tr.state.continuity, "ready");
    assertEquals(tr.state.behind, false);
    assert(tr.state.messagesByID["msg_a5"]);
  } finally {
    f.stop();
  }
});

Deno.test("switching to a session with a pending warm recovery wakes recovery immediately", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const other = { sidecarId: "server", sessionID: "other" };
  const prompt = userMsg("msg_u1", 4144, 100);
  const finalReply = assistantMsg("msg_a5", "msg_u1", 4243, 400, {
    text: "Final answer",
  });

  try {
    f.owner.setDemand({ sessions: [pilot, other], selected: pilot });
    await turns();
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      fixturePage("pilot", [prompt], undefined, undefined, {
        epoch: "e1",
        seq: 140,
      }),
    );
    await turns();

    f.owner.setDemand({ sessions: [pilot, other], selected: other });
    await turns();
    if (f.requests.length) {
      replyRequest(
        f.connection.rpc,
        f.requests.shift()!,
        fixturePage("other", [], undefined, undefined, { epoch: "e2", seq: 1 }),
      );
      await turns();
    }

    // Background head starts idle prefetch, which is superseded with unchanged witness -> backoff timer armed.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 176 },
    }, true);
    f.timers.advance(1500);
    await turns();
    const prefetchReq = f.requests.shift();
    assert(prefetchReq);
    replyRequest(
      f.connection.rpc,
      prefetchReq,
      supersededTranscript({
        owner: { sessionID: "pilot" },
        version: { generation: 0, revision: 0 },
        clock: { epoch: "e1", seq: 140 },
      }),
    );
    await turns();
    assertEquals(f.requests.length, 0);

    // Switching back to pilot wakes the pending recovery immediately without waiting for backoff.
    f.owner.setDemand({ sessions: [pilot, other], selected: pilot });
    await turns();
    const wakeReq = f.requests.shift();
    assert(wakeReq, "screen transition must immediately wake pending recovery");
    replyRequest(
      f.connection.rpc,
      wakeReq,
      fixturePage("pilot", [prompt, finalReply], undefined, undefined, {
        epoch: "e1",
        seq: 176,
      }),
    );
    await turns();
    assert(f.owner.get(pilot)!.state.messagesByID["msg_a5"]);
  } finally {
    f.stop();
  }
});

Deno.test("promoted background prefetch settling behind unchanged head triggers one follow-up catchup on screen", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const other = { sidecarId: "server", sessionID: "other" };
  const prompt = userMsg("msg_u1", 4144, 100);
  const perm = permRecord("request:per_11", 4230.5, 210);
  const finalReply = assistantMsg("msg_a5", "msg_u1", 4243, 400, {
    text: "You already had the first episode.",
  });

  try {
    f.owner.setDemand({ sessions: [pilot, other], selected: pilot });
    await turns();
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      fixturePage("pilot", [prompt, perm], undefined, undefined, {
        epoch: "e1",
        seq: 140,
      }),
    );
    await turns();

    f.owner.setDemand({ sessions: [pilot, other], selected: other });
    await turns();
    if (f.requests.length) {
      replyRequest(
        f.connection.rpc,
        f.requests.shift()!,
        fixturePage("other", [], undefined, undefined, { epoch: "e2", seq: 1 }),
      );
      await turns();
    }

    // Background head seq 176 starts an idle prefetch.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 176 },
      messageID: "msg_a5",
    }, true);
    f.timers.advance(1500);
    await turns();
    const prefetchReq = f.requests.shift();
    assert(prefetchReq);

    // User switches back to pilot while prefetch is still in flight (no newer head arrives).
    f.owner.setDemand({ sessions: [pilot, other], selected: pilot });
    await turns();
    assertEquals(f.requests.length, 0);

    // Prefetch settles at seq 140 (still behind unchanged seq 176) -> triggers one catchup.
    replyRequest(
      f.connection.rpc,
      prefetchReq,
      fixturePage("pilot", [prompt, perm], undefined, undefined, {
        epoch: "e1",
        seq: 140,
      }),
    );
    await turns();
    const catchupReq = f.requests.shift();
    assert(
      catchupReq,
      "promoted prefetch settling behind serverHead must trigger one catchup read",
    );
    replyRequest(
      f.connection.rpc,
      catchupReq,
      fixturePage("pilot", [prompt, perm, finalReply], undefined, undefined, {
        epoch: "e1",
        seq: 176,
      }),
    );
    await turns();
    assertEquals(f.owner.get(pilot)!.state.behind, false);
    assert(f.owner.get(pilot)!.state.messagesByID["msg_a5"]);
  } finally {
    f.stop();
  }
});

Deno.test("prepending older pages of the same split turn never leaks error/interrupted across shifted reply keys and preserves final reply", () => {
  const prompt = userMsg("u1", 4144, 100);
  const a1 = assistantMsg("a1", "u1", 4145, 110);
  const p1 = milestoneRecord("mil1", 4149.5, 120);
  const a2 = assistantMsg("a2", "u1", 4157, 130, { text: "Scenery catalogue" });
  const p2 = milestoneRecord("mil2", 4163.5, 140);
  const a3 = assistantMsg("a3", "u1", 4167, 150);
  const p3 = milestoneRecord("mil3", 4174.5, 160);
  const a4 = assistantMsg("a4", "u1", 4177, 170, { text: "Storyboard" });
  const milestones12 = Array.from(
    { length: 12 },
    (_, i) => milestoneRecord(`mil_mid_${i}`, 4185.5 + i * 4, 180 + i),
  );
  const a5 = assistantMsg("a5", "u1", 4233, 300, {
    error: { kind: "tool", message: "transient tool notice" },
    interrupted: true,
  });
  const pLast = milestoneRecord("mil_last", 4239.5, 310);
  const a6 = assistantMsg("a6", "u1", 4243, 320, {
    text: "You already had the first episode.",
  });

  const page1: Message[] = [...milestones12.slice(6), a5, pLast, a6];
  const page2: Message[] = [p2, a3, p3, a4, ...milestones12.slice(0, 6)];
  const page3: Message[] = [prompt, a1, p1, a2];

  const projection = createTranscriptProjection();
  projection.reset(page1);
  projection.reconcile(page2);
  projection.reconcile(page3);

  // Earlier prepended runs that took over reply:u1 and reply:u1:1 must NOT inherit a5's error/interrupted.
  const firstRun = projection.state.repliesByID["reply:u1"];
  assertEquals(firstRun.messageIDs, ["a1"]);
  assertEquals(firstRun.isTailRun, false);
  assertEquals(
    firstRun.message.role === "assistant" && firstRun.message.error,
    undefined,
  );
  assertEquals(
    firstRun.message.role === "assistant" && firstRun.message.interrupted,
    false,
  );

  // Final run a6 remains intact. In 2.427 the milestone interval belongs to the
  // following reply's pre-reply fold; its disclosed rows retain native topology.
  const keys = projection.state.turnPathCollapse.keys;
  assertEquals(keys.at(-1), "reply:u1:5");
  assertEquals(projection.state.repliesByID["reply:u1:5"].messageIDs, ["a6"]);
  assertEquals(projection.state.repliesByID["reply:u1:5"].isTailRun, true);
  const milKey = projection.state.records.owners["mil_mid_0"];
  assertEquals(projection.state.records.groups[milKey].members.length, 12);
  assertEquals(
    projection.state.turnPathCollapse.leadingOwners.get(milKey),
    "reply:u1:4",
  );
  const conn = turnPathRowConnectionsByKey({
    keys: projection.state.records.keys,
    rowKey: milKey,
    groups: projection.state.records.groups,
    replies: projection.state.repliesByID,
  });
  assertEquals(conn, { connectAbove: true, connectBelow: true });
});
