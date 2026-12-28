// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type ClientFrame,
  type ContentHeadFrame,
  entityKey,
  type EntityState,
  type Message,
  type MessagePolicy,
  PROTOCOL_VERSION,
} from "@otk/protocol";
import { SidecarConnection } from "../connection.ts";
import { createEntityStateStore, presentedEntity } from "../entity-state.ts";
import {
  isClockNewer,
  isServerHeadNewer,
  isTranscriptBehind,
  reconcileNewerPage,
  shouldDeferBackgroundResumeMiss,
  shouldFollowUpCatchup,
} from "../transcript.ts";
import {
  canStartIdlePrefetch,
  createTranscripts,
  type TranscriptClock,
} from "../transcripts.ts";
import {
  connectRequests,
  fixtureRequests,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";

function fakeClock() {
  let now = 0;
  let serial = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const value: TranscriptClock = {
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
  return {
    value,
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
  recoveryconcurrency: 2,
  recoverypending: 128,
  preloadms: 30,
  concurrency: 4,
};

function makeFixture(
  entities?: ReturnType<typeof createEntityStateStore>,
  idlePrefetchMs = 1500,
) {
  const time = fakeClock();
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
  const subscriptions = new Set<string>();
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: policy });
  connection.send = (frame) => {
    if (frame.t === "request") requests.push(frame);
  };
  Object.defineProperty(connection, "connected", {
    configurable: true,
    get: () => true,
  });
  connectRequests(connection.rpc);
  connection.subscribe = (id, enabled) => {
    if (enabled) subscriptions.add(id);
    else subscriptions.delete(id);
  };
  const owner = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
    clock: time.value,
    entities: entities ? () => entities : undefined,
    idlePrefetchMs,
  });
  const messages = (id: string, count = 5): Message[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `${id}-${String(i).padStart(3, "0")}`,
      sessionID: id,
      role: "user",
      time: { created: i },
      parts: [],
    }));
  const reply = async (
    index = 0,
    count = 5,
    clock = { epoch: "fixture", seq: count },
  ) => {
    const request = requests.splice(index, 1)[0];
    assert(request, "expected queued session.messages request");
    const input = request.params as { sessionID: string; before?: string };
    replyRequest(
      connection.rpc,
      request,
      fixturePage(
        input.sessionID,
        messages(input.sessionID, count),
        input.before,
        undefined,
        clock,
      ),
    );
    await turns();
  };
  return {
    owner,
    requests,
    subscriptions,
    connection,
    time,
    reply,
    stop() {
      owner.stop();
      connection.rpc.close();
    },
  };
}

Deno.test("isTranscriptBehind, isClockNewer, isServerHeadNewer, and canStartIdlePrefetch pure contracts", () => {
  assertEquals(
    isClockNewer({ epoch: "e1", seq: 6 }, { epoch: "e1", seq: 5 }),
    true,
  );
  assertEquals(
    isClockNewer({ epoch: "e1", seq: 5 }, { epoch: "e1", seq: 5 }),
    false,
  );
  assertEquals(
    isClockNewer({ epoch: "e1", seq: 4 }, { epoch: "e1", seq: 5 }),
    false,
  );
  assertEquals(
    isClockNewer({ epoch: "e2", seq: 1 }, { epoch: "e1", seq: 99 }),
    true,
  );

  assertEquals(isTranscriptBehind({ epoch: "e1", seq: 5 }, undefined), false);
  assertEquals(
    isTranscriptBehind({ epoch: "e1", seq: 5 }, {
      clock: { epoch: "e1", seq: 8 },
    }),
    true,
  );
  assertEquals(
    isTranscriptBehind({ epoch: "e1", seq: 8 }, {
      clock: { epoch: "e1", seq: 8 },
    }),
    false,
  );
  assertEquals(
    isTranscriptBehind({ epoch: "e1", seq: 9 }, {
      clock: { epoch: "e1", seq: 8 },
    }),
    false,
  );
  assertEquals(
    isTranscriptBehind(undefined, { clock: { epoch: "e1", seq: 1 } }),
    true,
  );
  assertEquals(
    isTranscriptBehind({ epoch: "e1", seq: 5 }, {
      clock: { epoch: "e2", seq: 1 },
    }),
    true,
  );
  assertEquals(
    isTranscriptBehind(
      { epoch: "e1", seq: 5 },
      { messageID: "m9" },
      (id) => id === "m9",
    ),
    false,
  );
  assertEquals(
    isTranscriptBehind(
      { epoch: "e1", seq: 5 },
      { messageID: "m9" },
      () => false,
    ),
    true,
  );
  assertEquals(
    isTranscriptBehind({ epoch: "e1", seq: 5 }, { updatedAt: 100 }),
    true,
  );

  assertEquals(
    isServerHeadNewer({ clock: { epoch: "e1", seq: 10 } }, {
      clock: { epoch: "e1", seq: 8 },
    }),
    true,
  );
  assertEquals(
    isServerHeadNewer({ clock: { epoch: "e1", seq: 7 } }, {
      clock: { epoch: "e1", seq: 8 },
    }),
    false,
  );

  assertEquals(
    canStartIdlePrefetch({
      foregroundBusy: false,
      hasPolicy: true,
      hasBehindCandidate: true,
    }),
    true,
  );
  assertEquals(
    canStartIdlePrefetch({
      foregroundBusy: true,
      hasPolicy: true,
      hasBehindCandidate: true,
    }),
    false,
  );
  assertEquals(
    canStartIdlePrefetch({
      foregroundBusy: false,
      hasPolicy: false,
      hasBehindCandidate: true,
    }),
    false,
  );
  assertEquals(
    canStartIdlePrefetch({
      foregroundBusy: false,
      hasPolicy: true,
      hasBehindCandidate: false,
    }),
    false,
  );

  // reconcileNewerPage pure contracts (migrated from reconcileServerHead)
  const oldHead = { clock: { epoch: "old", seq: 20 } };
  assertEquals(
    reconcileNewerPage({
      serverHead: oldHead,
      headAtStart: oldHead,
      nextClock: { epoch: "new", seq: 5 },
      epochsBeforeHead: new Set(["old"]),
      readSentAfterHead: true,
    }),
    { kind: "up-to-date", serverHead: undefined, behind: false },
  );
  // Late old-epoch head arriving mid-flight is also retired when epoch was replaced.
  assertEquals(
    reconcileNewerPage({
      serverHead: { clock: { epoch: "old", seq: 21 } },
      headAtStart: undefined,
      nextClock: { epoch: "new", seq: 5 },
      epochsBeforeHead: new Set(["old"]),
      readSentAfterHead: false,
    }),
    { kind: "up-to-date", serverHead: undefined, behind: false },
  );
  // Mid-flight new-epoch head newer than page is preserved.
  const newMidFlightHead = { clock: { epoch: "new", seq: 8 } };
  assertEquals(
    reconcileNewerPage({
      serverHead: newMidFlightHead,
      headAtStart: oldHead,
      nextClock: { epoch: "new", seq: 5 },
      epochsBeforeHead: new Set(["old"]),
      readSentAfterHead: false,
    }),
    { kind: "read-again", serverHead: newMidFlightHead, behind: true },
  );
  // Stale page still in priorEpoch does NOT retire a head already in a newer epoch.
  const aheadNewEpochHead = { clock: { epoch: "new", seq: 1 } };
  assertEquals(
    reconcileNewerPage({
      serverHead: aheadNewEpochHead,
      headAtStart: aheadNewEpochHead,
      nextClock: { epoch: "old", seq: 10 },
      epochsBeforeHead: new Set(["old"]),
      readSentAfterHead: true,
    }),
    { kind: "retry", serverHead: aheadNewEpochHead, behind: true },
  );

  // shouldFollowUpCatchup pure contracts
  const startHead = { clock: { epoch: "e1", seq: 8 } };
  const newerHead = { clock: { epoch: "e1", seq: 10 } };
  assertEquals(
    shouldFollowUpCatchup({
      behind: true,
      temperature: "screen",
      fetching: false,
      missing: false,
      cause: "prefetch",
      serverHead: newerHead,
      headAtStart: startHead,
    }),
    true,
  );
  // Loop guard: unchanged headAtStart never re-triggers.
  assertEquals(
    shouldFollowUpCatchup({
      behind: true,
      temperature: "screen",
      fetching: false,
      missing: false,
      cause: "catchup",
      serverHead: startHead,
      headAtStart: startHead,
    }),
    false,
  );
  // Warm background transcript does not trigger foreground follow-up.
  assertEquals(
    shouldFollowUpCatchup({
      behind: true,
      temperature: "warm",
      fetching: false,
      missing: false,
      cause: "prefetch",
      serverHead: newerHead,
      headAtStart: startHead,
    }),
    false,
  );
});

Deno.test("SidecarConnection advertises contentHead in hello and routes content.head to onHead listeners", async () => {
  const sent: ClientFrame[] = [];
  let socketRef:
    | {
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((event: { data: string }) => void) | null;
      onclose: (() => void) | null;
      send(data: string): void;
      close(): void;
    }
    | undefined;
  const connection = new SidecarConnection(
    "http://example.test",
    {
      status() {},
      frame() {},
    },
    {
      socket() {
        socketRef = {
          readyState: WebSocket.OPEN,
          onopen: null,
          onmessage: null,
          onclose: null,
          send(data: string) {
            sent.push(JSON.parse(data));
          },
          close() {
            this.readyState = WebSocket.CLOSED;
          },
        };
        return socketRef as unknown as WebSocket;
      },
    },
  );
  const headsA: ContentHeadFrame[] = [];
  const headsB: ContentHeadFrame[] = [];
  const unsubA = connection.onHead("s-a", (frame) => headsA.push(frame));
  connection.onHead("s-b", (frame) => headsB.push(frame));
  try {
    await connection.connect({
      authenticated: true,
      setupRequired: false,
      authType: "none",
      principal: "test",
      requests: fixtureRequests(),
    });
    assert(socketRef);
    socketRef.onopen?.();
    const hello = sent.find((frame) => frame.t === "hello");
    assert(hello && hello.t === "hello");
    assertEquals(hello.contentHead, true);

    socketRef.onmessage?.({
      data: JSON.stringify({
        t: "welcome",
        protocol: PROTOCOL_VERSION,
        contentHead: true,
        messages: policy,
        requests: fixtureRequests(),
        sidecar: {
          version: "test",
          build: "test",
          instance: "inst-1",
          harness: { kind: "test", version: "1", url: "" },
        },
      }),
    });
    assertEquals(connection.contentHead, true);

    const headA: ContentHeadFrame = {
      t: "content.head",
      sessionID: "s-a",
      clock: { epoch: "e1", seq: 42 },
      messageID: "m42",
      updatedAt: 1000,
    };
    socketRef.onmessage?.({ data: JSON.stringify(headA) });
    assertEquals(headsA, [headA]);
    assertEquals(headsB, []);

    unsubA();
    socketRef.onmessage?.({
      data: JSON.stringify({ ...headA, clock: { epoch: "e1", seq: 43 } }),
    });
    assertEquals(headsA.length, 1);
  } finally {
    connection.stop();
  }
});

Deno.test("idle prefetch waits for foreground idle + debounce, catches up one behind background session at a time", async () => {
  const states: Record<string, EntityState> = {};
  const entities = createEntityStateStore({ read: () => states });
  const f = makeFixture(entities, 1500);
  const a = { sidecarId: "server", sessionID: "a" };
  const b = { sidecarId: "server", sessionID: "b" };
  const c = { sidecarId: "server", sessionID: "c" };
  const keyB = entityKey("session", "b");

  try {
    f.owner.attachServer("server");
    // Open a, c, then switch to b so a and c stay warm/retained background sessions.
    f.owner.setDemand({ sessions: [a, b, c], selected: a });
    while (f.requests.length) await f.reply(0, 5, { epoch: "fixture", seq: 5 });
    f.owner.setDemand({ sessions: [a, b, c], selected: c });
    while (f.requests.length) await f.reply(0, 5, { epoch: "fixture", seq: 5 });
    f.owner.setDemand({ sessions: [a, b, c], selected: b });
    while (f.requests.length) await f.reply(0, 5, { epoch: "fixture", seq: 5 });

    const trA = f.owner.get(a)!;
    const trC = f.owner.get(c)!;
    assertEquals(trA.state.temperature, "warm");
    assertEquals(trC.state.temperature, "warm");
    assertEquals(f.subscriptions.has("a"), true);
    assertEquals(f.subscriptions.has("c"), true);

    // Foreground b is actively running.
    states[keyB] = presentedEntity("session", "b", "working");
    entities.observe([keyB], "live");
    await turns();

    // Background a and c receive content.head frames with newer clocks.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 8 },
      messageID: "a-007",
    }, true);
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "c",
      clock: { epoch: "fixture", seq: 9 },
      messageID: "c-008",
    }, true);

    assertEquals(trA.state.behind, true);
    assertEquals(trC.state.behind, true);

    // Even after 5 seconds, foreground is busy -> zero prefetch requests.
    f.time.advance(5000);
    await turns();
    assertEquals(f.requests.length, 0);

    // Foreground b becomes idle.
    states[keyB] = presentedEntity("session", "b", "none");
    entities.observe([keyB], "live");
    await turns();

    // Before debounce (1499ms) -> still zero prefetch requests.
    f.time.advance(1499);
    await turns();
    assertEquals(f.requests.length, 0);

    // At 1500ms -> exactly ONE behind session starts prefetching.
    f.time.advance(1);
    await turns();
    assertEquals(f.requests.length, 1);
    const firstSession =
      (f.requests[0].params as { sessionID: string }).sessionID;
    assert(firstSession === "a" || firstSession === "c");
    const firstTranscript = firstSession === "a" ? trA : trC;
    const secondTranscript = firstSession === "a" ? trC : trA;
    assertEquals(firstTranscript.state.loadingNewer, true);
    assertEquals(firstTranscript.state.loading, false);
    assertEquals(secondTranscript.state.loadingNewer, false);

    // Complete first prefetch -> clears behind & loadingNewer.
    await f.reply(
      0,
      firstSession === "a" ? 8 : 9,
      { epoch: "fixture", seq: firstSession === "a" ? 8 : 9 },
    );
    assertEquals(firstTranscript.state.behind, false);
    assertEquals(firstTranscript.state.loadingNewer, false);
    assertEquals(firstTranscript.state.serverHead, undefined);

    // After another debounce, the second behind session prefetches.
    f.time.advance(1500);
    await turns();
    assertEquals(f.requests.length, 1);
    await f.reply(
      0,
      firstSession === "a" ? 9 : 8,
      { epoch: "fixture", seq: firstSession === "a" ? 9 : 8 },
    );
    assertEquals(secondTranscript.state.behind, false);
    assertEquals(secondTranscript.state.loadingNewer, false);
    assertEquals(f.requests.length, 0);
  } finally {
    f.stop();
    entities.stop();
  }
});

Deno.test("switching back to a behind session triggers immediate catch-up with loadingNewer while keeping cached messages painted", async () => {
  const f = makeFixture(undefined, 1500);
  const a = { sidecarId: "server", sessionID: "a" };
  const b = { sidecarId: "server", sessionID: "b" };

  try {
    f.owner.setDemand({ sessions: [a, b], selected: a });
    while (f.requests.length) await f.reply(0, 5, { epoch: "fixture", seq: 5 });
    f.owner.setDemand({ sessions: [a, b], selected: b });
    while (f.requests.length) await f.reply(0, 5, { epoch: "fixture", seq: 5 });

    const trA = f.owner.get(a)!;
    assertEquals(trA.state.messageIDs.length, 5);

    // Background session a receives newer content.head.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 8 },
      messageID: "a-007",
    }, true);
    assertEquals(trA.state.behind, true);
    assertEquals(trA.state.loadingNewer, false);
    assertEquals(f.requests.length, 0);

    // User switches back to a BEFORE idle prefetch runs.
    f.owner.setDemand({ sessions: [a, b], selected: a });
    await turns();

    // Immediate foreground catch-up starts; existing 5 messages stay painted!
    assertEquals(f.requests.length, 1);
    assertEquals(
      (f.requests[0].params as { sessionID: string }).sessionID,
      "a",
    );
    assertEquals(trA.state.behind, true);
    assertEquals(trA.state.loadingNewer, true);
    assertEquals(trA.state.loading, false);
    assertEquals(trA.state.messageIDs.length, 5);

    // Catch-up finishes -> 8 messages painted, behind & loadingNewer cleared.
    await f.reply(0, 8, { epoch: "fixture", seq: 8 });
    assertEquals(trA.state.behind, false);
    assertEquals(trA.state.loadingNewer, false);
    assertEquals(trA.state.serverHead, undefined);
    assertEquals(trA.state.messageIDs.length, 8);
  } finally {
    f.stop();
  }
});

Deno.test("stale content.head never marks transcript behind, and live content advancing clock clears behind", async () => {
  const f = makeFixture(undefined, 1500);
  const a = { sidecarId: "server", sessionID: "a" };
  const b = { sidecarId: "server", sessionID: "b" };

  try {
    f.owner.setDemand({ sessions: [a, b], selected: a });
    while (f.requests.length) await f.reply(0, 5, { epoch: "fixture", seq: 5 });
    f.owner.setDemand({ sessions: [a, b], selected: b });
    while (f.requests.length) await f.reply(0, 5, { epoch: "fixture", seq: 5 });

    const trA = f.owner.get(a)!;

    // Equal or older head does not mark behind.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 5 },
    }, true);
    assertEquals(trA.state.behind, false);
    assertEquals(trA.state.serverHead, undefined);

    // Newer head sets behind = true.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 6 },
    }, true);
    assertEquals(trA.state.behind, true);

    // A live content frame advancing clock to seq 6 clears behind automatically.
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 6 },
      event: {
        op: "message.upsert",
        message: {
          id: "a-005",
          sessionID: "a",
          role: "user",
          time: { created: 6 },
          parts: [],
        },
      },
    }, true);
    assertEquals(trA.state.behind, false);
    assertEquals(trA.state.serverHead, undefined);
  } finally {
    f.stop();
  }
});

Deno.test("owner-changed invalidation and epoch replacement retire stale serverHead so idle prefetch does not spin", async () => {
  const f = makeFixture(undefined, 1500);
  const a = { sidecarId: "server", sessionID: "a" };
  const b = { sidecarId: "server", sessionID: "b" };

  try {
    f.owner.setDemand({ sessions: [a, b], selected: a });
    {
      const req = f.requests.splice(0, 1)[0];
      const page = fixturePage(
        "a",
        [
          {
            id: "a-000",
            sessionID: "a",
            role: "user",
            time: { created: 0 },
            parts: [],
          },
        ],
        undefined,
        undefined,
        { epoch: "old-epoch", seq: 5 },
      );
      page.version = { generation: 5, revision: 3 };
      page.session = { ...page.session, owner: "inst-old" };
      replyRequest(f.connection.rpc, req, page);
      await turns();
    }
    f.owner.setDemand({ sessions: [a, b], selected: b });
    while (f.requests.length) await f.reply(0, 5, { epoch: "fixture", seq: 5 });

    const trA = f.owner.get(a)!;
    assertEquals(trA.state.temperature, "warm");

    // Warm transcript receives a clocked head in the old epoch.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "a",
      clock: { epoch: "old-epoch", seq: 20 },
      messageID: "a-019",
    }, true);
    assertEquals(trA.state.behind, true);

    // Owner changes to inst-new, starting a replacement read.
    f.owner.receive("server", {
      t: "transcript.invalidated",
      sessionID: "a",
      instanceID: "inst-new",
      fromInstanceID: "inst-old",
      reason: "owner-changed",
      version: { generation: 0, revision: 1 },
    }, true);
    await turns();
    assertEquals(f.requests.length, 1);

    // Replacement page settles under the new owner and new stream epoch.
    {
      const req = f.requests.splice(0, 1)[0];
      const page = fixturePage(
        "a",
        [
          {
            id: "a-000",
            sessionID: "a",
            role: "user",
            time: { created: 0 },
            parts: [],
          },
        ],
        undefined,
        undefined,
        { epoch: "new-epoch", seq: 2 },
      );
      page.version = { generation: 0, revision: 1 };
      page.session = { ...page.session, owner: "inst-new" };
      replyRequest(f.connection.rpc, req, page);
      await turns();
    }

    assertEquals(trA.state.behind, false);
    assertEquals(trA.state.serverHead, undefined);

    // Advancing idle clock must not spin prefetch for the replaced epoch.
    f.time.advance(5000);
    await turns();
    assertEquals(f.requests.length, 0);
  } finally {
    f.stop();
  }
});

Deno.test("mid-flight content.head during an on-screen or transitioning read triggers one follow-up catch-up and cannot spin", async () => {
  const f = makeFixture(undefined, 1500);
  const a = { sidecarId: "server", sessionID: "a" };
  const b = { sidecarId: "server", sessionID: "b" };

  try {
    f.owner.setDemand({ sessions: [a, b], selected: a });
    while (f.requests.length) await f.reply(0, 5, { epoch: "fixture", seq: 5 });
    f.owner.setDemand({ sessions: [a, b], selected: b });
    while (f.requests.length) await f.reply(0, 5, { epoch: "fixture", seq: 5 });

    const trA = f.owner.get(a)!;

    // 1. Background head seq 8 starts an idle prefetch read.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 8 },
      messageID: "a-007",
    }, true);
    f.time.advance(1500);
    await turns();
    assertEquals(f.requests.length, 1);

    // 2. While prefetch is in flight, newer head seq 10 arrives and user switches to a.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 10 },
      messageID: "a-009",
    }, true);
    f.owner.setDemand({ sessions: [a, b], selected: a });
    await turns();
    assertEquals(f.requests.length, 1);

    // 3. First read settles at seq 8 -> still behind seq 10 while on screen -> triggers follow-up catch-up.
    await f.reply(0, 8, { epoch: "fixture", seq: 8 });
    assertEquals(
      f.requests.length,
      1,
      "settled read still behind on screen must trigger one follow-up catch-up read",
    );
    assertEquals(trA.state.behind, true);
    assertEquals(trA.state.loadingNewer, true);

    // 4. Follow-up read settles at seq 10 -> clears behind and loadingNewer.
    await f.reply(0, 10, { epoch: "fixture", seq: 10 });
    assertEquals(trA.state.behind, false);
    assertEquals(trA.state.loadingNewer, false);
    assertEquals(trA.state.messageIDs.length, 10);
    assertEquals(f.requests.length, 0);

    // 5. Loop guard: if a follow-up read still fails to advance past seq 10, it must NOT spin forever.
    f.owner.setDemand({ sessions: [a, b], selected: b });
    await turns();
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 12 },
    }, true);
    f.time.advance(1500);
    await turns();
    assertEquals(f.requests.length, 1);

    f.owner.receive("server", {
      t: "content.head",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 14 },
    }, true);
    f.owner.setDemand({ sessions: [a, b], selected: a });
    await turns();

    // First read settles at seq 12 -> triggers 1 follow-up read for seq 14.
    await f.reply(0, 10, { epoch: "fixture", seq: 12 });
    assertEquals(f.requests.length, 1);

    // Follow-up read STILL returns seq 12 -> must stop, no infinite loop.
    await f.reply(0, 10, { epoch: "fixture", seq: 12 });
    assertEquals(
      f.requests.length,
      0,
      "follow-up catch-up must not spin when server fails to advance for the same head",
    );
  } finally {
    f.stop();
  }
});

Deno.test("removing a sidecar while reads or idle prefetch are in flight does not throw Unknown sidecar", async () => {
  const time = fakeClock();
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
  let removed = false;
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: policy });
  connection.send = (frame) => {
    if (frame.t === "request") requests.push(frame);
  };
  Object.defineProperty(connection, "connected", {
    configurable: true,
    get: () => !removed,
  });
  connectRequests(connection.rpc);
  connection.subscribe = () => {};

  const owner = createTranscripts({
    connection: (server) => {
      if (removed) throw new Error(`Unknown sidecar: ${server}`);
      return connection;
    },
    entry: () => undefined,
    clock: time.value,
    idlePrefetchMs: 1500,
  });

  const a = { sidecarId: "server", sessionID: "a" };
  const b = { sidecarId: "server", sessionID: "b" };

  try {
    // 1. Open a and b, then trigger an idle prefetch on a.
    owner.setDemand({ sessions: [a, b], selected: a });
    {
      const req = requests.splice(0, 1)[0];
      replyRequest(
        connection.rpc,
        req,
        fixturePage("a", [], undefined, undefined, {
          epoch: "fixture",
          seq: 1,
        }),
      );
      await turns();
    }
    owner.setDemand({ sessions: [a, b], selected: b });
    {
      const req = requests.splice(0, 1)[0];
      replyRequest(
        connection.rpc,
        req,
        fixturePage("b", [], undefined, undefined, {
          epoch: "fixture",
          seq: 1,
        }),
      );
      await turns();
    }

    owner.receive("server", {
      t: "content.head",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 5 },
    }, true);
    time.advance(1500);
    await turns();
    assertEquals(requests.length, 1);

    // 2. Remove the sidecar while the prefetch read is in flight.
    //    `removeServer` stops owners before the sidecar collection deletes the connection.
    const inFlight = requests.splice(0, 1)[0];
    owner.removeServer("server");
    removed = true;

    // 3. Settle the in-flight request after removal -> must not throw Unknown sidecar.
    replyRequest(
      connection.rpc,
      inFlight,
      fixturePage("a", [], undefined, undefined, { epoch: "fixture", seq: 5 }),
    );
    await turns();
    // Yield a macrotask so any unhandled rejection surfaces cleanly.
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    owner.stop();
    connection.rpc.close();
  }
});

Deno.test("shouldDeferBackgroundResumeMiss pure contract", () => {
  assertEquals(
    shouldDeferBackgroundResumeMiss({
      temperature: "warm",
      hasBaseline: true,
      contentHead: true,
    }),
    true,
  );
  assertEquals(
    shouldDeferBackgroundResumeMiss({
      temperature: "screen",
      hasBaseline: true,
      contentHead: true,
    }),
    false,
  );
  assertEquals(
    shouldDeferBackgroundResumeMiss({
      temperature: "warm",
      hasBaseline: false,
      contentHead: true,
    }),
    false,
  );
  assertEquals(
    shouldDeferBackgroundResumeMiss({
      temperature: "warm",
      hasBaseline: true,
      contentHead: false,
    }),
    false,
  );
  assertEquals(
    shouldDeferBackgroundResumeMiss({
      temperature: "cold",
      hasBaseline: true,
      contentHead: true,
    }),
    false,
  );
});

Deno.test("reconnect with warm background sessions avoids session.messages storm and catches up cleanly on return or idle", async () => {
  const f = makeFixture(undefined, 1500);
  f.connection.contentHead = true;
  const a = { sidecarId: "server", sessionID: "a" };
  const b = { sidecarId: "server", sessionID: "b" };
  const c = { sidecarId: "server", sessionID: "c" };
  const d = { sidecarId: "server", sessionID: "d" };

  try {
    // Load a, c, d, then select b so a, c, d are warm with baselines at seq 5.
    for (const target of [a, c, d, b]) {
      f.owner.setDemand({ sessions: [a, b, c, d], selected: target });
      while (f.requests.length) {
        await f.reply(0, 5, { epoch: "fixture", seq: 5 });
      }
    }
    const trA = f.owner.get(a)!;
    const trC = f.owner.get(c)!;
    const trD = f.owner.get(d)!;
    assertEquals(trA.state.temperature, "warm");
    assertEquals(trC.state.temperature, "warm");
    assertEquals(trD.state.temperature, "warm");

    // Simulate reconnect welcome where all four sessions sent `from`.
    f.connection.resumingTranscript = () => true;
    f.owner.receive(
      "server",
      {
        t: "welcome",
        protocol: PROTOCOL_VERSION,
        contentHead: true,
        transcriptResume: true,
        messages: policy,
        requests: fixtureRequests(),
        sidecar: {
          version: "test",
          build: "test",
          instance: "inst-1",
          harness: { kind: "test", version: "1", url: "" },
        },
      },
      true,
    );
    await turns();
    assertEquals(f.requests.length, 0);

    // Selected b resumes with an immediate delta -> 0 page reads.
    f.connection.resumingTranscript = (id) => id !== "b";
    f.owner.receive(
      "server",
      {
        t: "transcript.resume",
        sessionID: "b",
        delta: {
          from: {
            clock: { epoch: "fixture", seq: 5 },
            version: { generation: 0, revision: 0 },
          },
          clock: { epoch: "fixture", seq: 5 },
          events: [],
        },
      },
      true,
    );

    // Warm background a had missed events -> server sends coalesced miss + content.head (seq 8).
    f.connection.resumingTranscript = (id) => id === "c" || id === "d";
    f.owner.receive("server", { t: "transcript.resume", sessionID: "a" }, true);
    f.owner.receive(
      "server",
      {
        t: "content.head",
        sessionID: "a",
        clock: { epoch: "fixture", seq: 8 },
        messageID: "a-007",
      },
      true,
    );

    // Warm background c was unchanged -> server sends empty delta -> stays live, behind = false.
    f.connection.resumingTranscript = (id) => id === "d";
    f.owner.receive(
      "server",
      {
        t: "transcript.resume",
        sessionID: "c",
        delta: {
          from: {
            clock: { epoch: "fixture", seq: 5 },
            version: { generation: 0, revision: 0 },
          },
          clock: { epoch: "fixture", seq: 5 },
          events: [],
        },
      },
      true,
    );

    // Warm background d missed replay (e.g. server restart) -> miss with no content.head.
    f.connection.resumingTranscript = () => false;
    f.owner.receive("server", { t: "transcript.resume", sessionID: "d" }, true);
    await turns();

    // Zero session.messages storm immediately after reconnect!
    assertEquals(
      f.requests.length,
      0,
      "warm background resume misses must not trigger immediate session.messages storm",
    );
    assertEquals(trA.state.behind, true);
    assertEquals(trA.state.serverHead?.clock, { epoch: "fixture", seq: 8 });
    assertEquals(trA.state.messageIDs.length, 5);
    assertEquals(trC.state.behind, false);
    assertEquals(trD.state.behind, true);

    // Switching back to unchanged c triggers ZERO session.messages reads.
    f.owner.setDemand({ sessions: [a, b, c, d], selected: c });
    await turns();
    assertEquals(f.requests.length, 0);

    // Switching back to behind a immediately catches up while keeping 5 cached messages painted.
    f.owner.setDemand({ sessions: [a, b, c, d], selected: a });
    await turns();
    assertEquals(f.requests.length, 1);
    assertEquals(
      (f.requests[0].params as { sessionID: string }).sessionID,
      "a",
    );
    assertEquals(trA.state.loadingNewer, true);
    assertEquals(trA.state.loading, false);
    assertEquals(trA.state.messageIDs.length, 5);

    await f.reply(0, 8, { epoch: "fixture", seq: 8 });
    assertEquals(trA.state.behind, false);
    assertEquals(trA.state.loadingNewer, false);
    assertEquals(trA.state.messageIDs.length, 8);
    assertEquals(f.requests.length, 0);

    // Behind background d catches up cleanly via idle prefetch after debounce.
    f.time.advance(1500);
    await turns();
    assertEquals(f.requests.length, 1);
    assertEquals(
      (f.requests[0].params as { sessionID: string }).sessionID,
      "d",
    );
    await f.reply(0, 8, { epoch: "fixture", seq: 8 });
    assertEquals(trD.state.behind, false);
    assertEquals(trD.state.messageIDs.length, 8);
    assertEquals(f.requests.length, 0);
  } finally {
    f.stop();
  }
});
