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
