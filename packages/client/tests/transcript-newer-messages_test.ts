// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type ClientFrame,
  type IndexEntry,
  ledgerLabel,
  type Message,
  MESSAGE_PAGE_SIZE,
  type MessagePolicy,
  PROTOCOL_VERSION,
  supersededTranscript,
  type UserMessage,
} from "@otk/protocol";
import { SidecarConnection } from "../connection.ts";
import { RequestFailure } from "../failures.ts";
import { failureValue } from "../failure-features.ts";
import { createMemoryCacheStorage, LocalCache } from "../local-cache.ts";
import { createSessionVerdicts } from "../session-verdicts.ts";
import {
  boundaryReadReplacementOutcome,
  createTranscript,
  decideScreenWake,
  decideSupersededReadResolution,
  isNewerReadInProgress,
  isPagingRetired,
  isPagingWaitingForNewest,
  isTranscriptResumingActive,
  isTranscriptRetryDelayCapped,
  reconcileNewerPage,
  type ReconcileSettledNewerInput,
  reconcileSettledNewerMessages,
  TRANSCRIPT_READ_DEADLINE_MS,
  type TranscriptState,
} from "../transcript.ts";
import { activeProgressRecord } from "../transcript-projection.ts";
import { createTranscripts, type TranscriptClock } from "../transcripts.ts";
import {
  bootstrapFetch,
  connectRequests,
  fixtureRequests,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";
import { browserEnvironment, type ClientEnvironment } from "../environment.ts";

function fakeTimers() {
  let now = 1000;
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
    ...browserEnvironment(),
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
    pendingCount() {
      return timers.size;
    },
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
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const policy: MessagePolicy = {
  ...fixtureMessagePolicy,
  coolms: 100,
  retryms: 200,
  recoveryconcurrency: 2,
  recoverypending: 128,
  preloadms: 30,
  concurrency: 2,
};

function userMsg(
  id: string,
  created: number,
  sessionID = "pilot",
  options: { queued?: boolean; text?: string } = {},
): UserMessage {
  return {
    id,
    sessionID,
    role: "user",
    sourceOrder: created,
    time: { created },
    ...(options.queued ? { inbox: { delivery: "queue" as const } } : {}),
    parts: [{
      id: `${id}:text:0`,
      kind: "text",
      synthetic: false,
      blocks: [{
        b: "paragraph",
        inline: [{ i: "text", text: options.text ?? `prompt ${id}` }],
      }],
    }],
  };
}

function makeFixture(options: {
  policy?: () => MessagePolicy | undefined;
  connected?: () => boolean;
  entry?: (sidecar: string, session: string) => IndexEntry | undefined;
  cache?: LocalCache;
} = {}) {
  const timers = fakeTimers();
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: policy });
  connection.send = (frame) => {
    if (frame.t === "request") requests.push(frame);
  };
  Object.defineProperty(connection, "connected", {
    configurable: true,
    get: options.connected ?? (() => true),
  });
  Object.defineProperty(connection, "transcriptReadOutcomes", {
    configurable: true,
    get: () => true,
  });
  if (options.policy) {
    Object.defineProperty(connection, "messages", {
      configurable: true,
      get: options.policy,
    });
  }
  connectRequests(connection.rpc);
  connection.subscribe = () => {};
  const owner = createTranscripts({
    connection: () => connection,
    entry: options.entry ?? (() => undefined),
    clock: timers.clock,
    environment: timers.environment,
    localCache: options.cache ? () => options.cache : undefined,
    idlePrefetchMs: 1500,
  });
  const reply = async (
    request: Extract<ClientFrame, { t: "request" }>,
    items: Message[],
    clock: { epoch: string; seq: number },
    extra: Partial<ReturnType<typeof fixturePage>> = {},
  ) => {
    const input = request.params as { sessionID: string; before?: string };
    const base = fixturePage(
      input.sessionID,
      items,
      undefined,
      undefined,
      clock,
    );
    replyRequest(connection.rpc, request, { ...base, ...extra });
    await turns();
  };
  return {
    owner,
    requests,
    connection,
    timers,
    reply,
    stop() {
      owner.stop();
      connection.rpc.close();
    },
  };
}

function directFixture(options: {
  entry?: (sidecar: string, session: string) => IndexEntry | undefined;
  acquire?: Parameters<typeof createTranscript>[3];
} = {}) {
  const f = makeFixture();
  const target = { sidecarId: "server", sessionID: "pilot" };
  const entry = options.entry ?? (() => undefined);
  const verdicts = createSessionVerdicts(entry);
  const transcript = createTranscript(
    target,
    () => f.connection,
    entry,
    options.acquire ?? ((run) => run()),
    undefined,
    () => policy,
    undefined,
    undefined,
    undefined,
    undefined,
    verdicts,
    undefined,
    undefined,
    f.timers.environment,
  );
  return {
    ...f,
    target,
    transcript,
    verdicts,
    stop() {
      transcript.stop();
      f.stop();
    },
  };
}

/** Shared invariant: behind on screen means loading (with an in-flight read),
 * waiting with something that wakes it (retry/resume timer, lane blocker, or
 * policy/connection wait), or failed (with Retry). When not behind, newerMessages
 * must never claim loading. */
function assertNewerMessagesInvariant(
  state: TranscriptState,
  wake: {
    inFlightReads: number;
    pendingTimers: number;
    laneBlocked?: boolean;
    awaitingPolicyOrConnection?: boolean;
  },
  context: string,
) {
  const nm = state.newerMessages;
  if (state.temperature === "screen" && state.behind) {
    if (nm.kind === "loading") {
      assert(
        wake.inFlightReads > 0,
        `${context}: newerMessages is loading with zero in-flight reads`,
      );
      return;
    }
    if (nm.kind === "waiting") {
      if (nm.reason === "retry" || nm.reason === "resume") {
        assert(
          wake.pendingTimers > 0,
          `${context}: newerMessages waiting(${nm.reason}) has no wake timer`,
        );
      } else if (nm.reason === "lane") {
        assert(
          wake.laneBlocked || wake.inFlightReads > 0,
          `${context}: newerMessages waiting(lane) has no lane blocker or in-flight read`,
        );
      } else if (nm.reason === "policy" || nm.reason === "connection") {
        assert(
          wake.awaitingPolicyOrConnection,
          `${context}: newerMessages waiting(${nm.reason}) while policy/connection is available`,
        );
      }
      return;
    }
    if (nm.kind === "failed") {
      assert(
        typeof nm.retry === "function",
        `${context}: failed state must supply retry()`,
      );
      return;
    }
    throw new Error(
      `${context}: behind on screen with newerMessages=${nm.kind} ` +
        `(reads=${wake.inFlightReads}, timers=${wake.pendingTimers})`,
    );
  }
  assert(
    nm.kind !== "loading",
    `${context}: not behind on screen yet newerMessages is loading`,
  );
}

Deno.test("a head received while the initial lane is queued becomes loading when reading starts", async () => {
  const gate = Promise.withResolvers<void>();
  const f = directFixture({
    acquire: async (run) => {
      await gate.promise;
      return await run();
    },
  });
  const tr = f.transcript;
  try {
    tr.temperature("screen");
    tr.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 9 },
    });
    assertEquals(tr.state.newerMessages, { kind: "waiting", reason: "lane" });
    assertEquals(f.requests.length, 0);
    gate.resolve();
    await turns();
    assertEquals(f.requests.length, 1);
    assertEquals(tr.state.newerMessages.kind, "loading");
    assertNewerMessagesInvariant(tr.state, {
      inFlightReads: 1,
      pendingTimers: f.timers.pendingCount(),
    }, "head during lane admission");
    await f.reply(f.requests.shift()!, [userMsg("m1", 1)], {
      epoch: "e1",
      seq: 9,
    });
    assertEquals(tr.state.behind, false);
    assertNewerMessagesInvariant(tr.state, {
      inFlightReads: 0,
      pendingTimers: f.timers.pendingCount(),
    }, "admitted initial read settled");
  } finally {
    gate.resolve();
    f.stop();
  }
});

Deno.test("post-settle reconciliation clears a refusal arriving during superseded catch-up", async () => {
  const f = directFixture();
  const tr = f.transcript;
  try {
    tr.temperature("screen");
    await turns();
    await f.reply(f.requests.shift()!, [userMsg("m1", 1)], {
      epoch: "e1",
      seq: 5,
    });
    tr.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 8 },
    });
    await turns();
    const catchup = f.requests.shift()!;
    f.verdicts.refuse(
      f.target,
      new RequestFailure({
        code: "session.missing",
        retry: "none",
        diagnosticID: "during-catchup",
      }),
    );
    replyRequest(
      f.connection.rpc,
      catchup,
      supersededTranscript({
        owner: { sessionID: "pilot" },
        version: { generation: 0, revision: 0 },
        clock: { epoch: "e1", seq: 5 },
      }),
    );
    await turns();
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
    assertEquals(f.requests.length, 0);
    assertNewerMessagesInvariant(tr.state, {
      inFlightReads: 0,
      pendingTimers: f.timers.pendingCount(),
    }, "post-settle refusal");
    let notifications = 0;
    let newerNotifications = 0;
    const settledNewer = tr.state.newerMessages;
    const release = tr.subscribe((state) => {
      notifications++;
      if (state.newerMessages !== settledNewer) newerNotifications++;
    });
    tr.temperature("screen");
    assertEquals(notifications, 0, "settled refused wake must not publish");
    tr.temperature("warm");
    const afterCooling = notifications;
    tr.temperature("warm");
    assertEquals(
      notifications,
      afterCooling,
      "same warm temperature must not publish",
    );
    tr.temperature("screen");
    assertEquals(
      newerNotifications,
      0,
      "temperature and attention publications must not reset settled newerMessages",
    );
    release();
  } finally {
    f.stop();
  }
});

Deno.test("settled deleted transcript repeated wakes do not publish redundant state", async () => {
  let deleted = false;
  const f = directFixture({
    entry: () =>
      deleted
        ? { id: "pilot", deleted: { at: 1000, how: "otk" } } as IndexEntry
        : undefined,
  });
  const tr = f.transcript;
  try {
    tr.temperature("screen");
    await turns();
    await f.reply(f.requests.shift()!, [userMsg("m1", 1)], {
      epoch: "e1",
      seq: 5,
    });
    deleted = true;
    let notifications = 0;
    let newerNotifications = 0;
    const settledNewer = tr.state.newerMessages;
    const release = tr.subscribe((state) => {
      notifications++;
      if (state.newerMessages !== settledNewer) newerNotifications++;
    });
    tr.temperature("screen");
    assertEquals(notifications, 0);
    tr.temperature("warm");
    tr.temperature("screen");
    assertEquals(
      newerNotifications,
      0,
      "temperature and attention publications must not reset settled newerMessages",
    );
    assertNewerMessagesInvariant(tr.state, {
      inFlightReads: 0,
      pendingTimers: f.timers.pendingCount(),
    }, "settled deleted wake");
    release();
  } finally {
    f.stop();
  }
});

Deno.test("queued supersession wake survives screen reapplication without duplicate reads", async () => {
  const f = directFixture();
  const tr = f.transcript;
  const original = globalThis.queueMicrotask;
  const wakes: VoidFunction[] = [];
  try {
    tr.temperature("screen");
    await turns();
    await f.reply(f.requests.shift()!, [userMsg("m1", 1)], {
      epoch: "e1",
      seq: 5,
    });
    tr.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 9 },
    });
    await turns();
    globalThis.queueMicrotask = (run) => wakes.push(run);
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      supersededTranscript({
        owner: { sessionID: "pilot" },
        version: { generation: 0, revision: 1 },
        clock: { epoch: "e1", seq: 9 },
      }),
    );
    await turns();
    assert(wakes.length > 0);
    const state = tr.state.newerMessages;
    assert(isNewerReadInProgress(state));
    tr.temperature("screen");
    assertEquals(tr.state.newerMessages, state);
    assertEquals(f.requests.length, 0, "queued successor owns the next read");
    assertNewerMessagesInvariant(tr.state, {
      inFlightReads: 1,
      pendingTimers: f.timers.pendingCount(),
      laneBlocked: true,
    }, "scheduled wake");
    globalThis.queueMicrotask = original;
    while (wakes.length) wakes.shift()!();
    await turns();
    assertEquals(f.requests.length, 1);
    await f.reply(f.requests.shift()!, [userMsg("m1", 1), userMsg("m2", 2)], {
      epoch: "e1",
      seq: 9,
    }, { version: { generation: 0, revision: 1 } });
    assertEquals(tr.state.behind, false);
    assertNewerMessagesInvariant(tr.state, {
      inFlightReads: 0,
      pendingTimers: f.timers.pendingCount(),
    }, "successor settled");
  } finally {
    globalThis.queueMicrotask = original;
    f.stop();
  }
});

Deno.test("superseded wake bailout reconciles after a replacement read has already settled behind", async () => {
  const f = directFixture();
  const tr = f.transcript;
  const original = globalThis.queueMicrotask;
  const wakes: VoidFunction[] = [];
  try {
    tr.temperature("screen");
    await turns();
    await f.reply(f.requests.shift()!, [userMsg("m1", 1)], {
      epoch: "e1",
      seq: 5,
    });
    tr.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 9 },
    });
    await turns();
    globalThis.queueMicrotask = (run) => wakes.push(run);
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      supersededTranscript({
        owner: { sessionID: "pilot" },
        version: { generation: 0, revision: 1 },
        clock: { epoch: "e1", seq: 9 },
      }),
    );
    await turns();
    assert(wakes.length > 0);
    void tr.refetch();
    await turns();
    assertEquals(f.requests.length, 1);
    await f.reply(f.requests.shift()!, [userMsg("m1", 1)], {
      epoch: "e1",
      seq: 8,
    }, { version: { generation: 0, revision: 1 } });
    globalThis.queueMicrotask = original;
    while (wakes.length) wakes.shift()!();
    await turns();
    assertEquals(
      f.requests.length,
      0,
      "retired wake must not duplicate its replacement",
    );
    assertEquals(tr.state.behind, true);
    assert(
      tr.state.newerMessages.kind === "waiting" &&
        tr.state.newerMessages.reason === "retry",
    );
    assertNewerMessagesInvariant(tr.state, {
      inFlightReads: 0,
      pendingTimers: f.timers.pendingCount(),
    }, "superseded wake bailout");
  } finally {
    globalThis.queueMicrotask = original;
    f.stop();
  }
});

Deno.test("invalidation retires a queued supersession wake and preserves behind-screen recovery", async () => {
  const f = directFixture();
  const tr = f.transcript;
  const original = globalThis.queueMicrotask;
  const wakes: VoidFunction[] = [];
  try {
    tr.temperature("screen");
    await turns();
    await f.reply(f.requests.shift()!, [userMsg("m1", 1)], {
      epoch: "e1",
      seq: 5,
    });
    tr.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 9 },
    });
    await turns();
    globalThis.queueMicrotask = (run) => wakes.push(run);
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      supersededTranscript({
        owner: { sessionID: "pilot" },
        version: { generation: 0, revision: 1 },
        clock: { epoch: "e1", seq: 9 },
      }),
    );
    await turns();
    assert(wakes.length > 0);
    tr.receive("server", {
      t: "content",
      sessionID: "pilot",
      event: { op: "stream.reconcile" },
    });
    globalThis.queueMicrotask = original;
    while (wakes.length) wakes.shift()!();
    await turns();
    assertEquals(f.requests.length, 0);
    assertEquals(tr.state.behind, true);
    assertEquals(tr.state.newerMessages.kind, "waiting");
    assert(
      tr.state.newerMessages.kind === "waiting" &&
        tr.state.newerMessages.reason === "retry",
    );
    assertNewerMessagesInvariant(tr.state, {
      inFlightReads: 0,
      pendingTimers: f.timers.pendingCount(),
    }, "invalidated queued wake");
    f.timers.advance(policy.retryms);
    await turns();
    assertEquals(f.requests.length, 1);
    await f.reply(f.requests.shift()!, [userMsg("m1", 1), userMsg("m2", 2)], {
      epoch: "e1",
      seq: 9,
    }, { version: { generation: 0, revision: 1 } });
    assertEquals(tr.state.behind, false);
    assertNewerMessagesInvariant(tr.state, {
      inFlightReads: 0,
      pendingTimers: f.timers.pendingCount(),
    }, "invalidated wake recovered");
  } finally {
    globalThis.queueMicrotask = original;
    f.stop();
  }
});

for (const source of ["page", "resume"] as const) {
  Deno.test(`bailed ${source} follow-up microtask settles its lane wait after cooling`, async () => {
    const f = directFixture();
    const tr = f.transcript;
    const original = globalThis.queueMicrotask;
    const wakes: VoidFunction[] = [];
    try {
      tr.temperature("screen");
      await turns();
      await f.reply(f.requests.shift()!, [userMsg("m1", 1)], {
        epoch: "e1",
        seq: 5,
      });
      if (source === "resume") {
        f.connection.resumingTranscript = () => true;
        tr.receive("server", {
          t: "welcome",
          protocol: PROTOCOL_VERSION,
          transcriptResume: true,
          messages: policy,
          requests: fixtureRequests(),
          sidecar: {
            version: "test",
            build: "test",
            instance: "inst-1",
            harness: { kind: "test", version: "1", url: "" },
          },
        });
      }
      tr.receive("server", {
        t: "content.head",
        sessionID: "pilot",
        clock: { epoch: "e1", seq: 9 },
      });
      await turns();
      globalThis.queueMicrotask = (run) => wakes.push(run);
      if (source === "resume") {
        f.connection.resumingTranscript = () => false;
        tr.receive("server", {
          t: "transcript.resume",
          sessionID: "pilot",
          delta: {
            from: {
              clock: { epoch: "e1", seq: 5 },
              version: { generation: 0, revision: 0 },
            },
            clock: { epoch: "e1", seq: 5 },
            events: [],
          },
        });
      } else {
        tr.receive("server", {
          t: "content.head",
          sessionID: "pilot",
          clock: { epoch: "e1", seq: 10 },
        });
        replyRequest(
          f.connection.rpc,
          f.requests.shift()!,
          fixturePage("pilot", [userMsg("m1", 1)], undefined, undefined, {
            epoch: "e1",
            seq: 9,
          }),
        );
      }
      await turns();
      assert(wakes.length > 0);
      assertEquals(tr.state.newerMessages, { kind: "waiting", reason: "lane" });
      tr.temperature("warm");
      globalThis.queueMicrotask = original;
      while (wakes.length) wakes.shift()!();
      await turns();
      assertEquals(tr.state.behind, true);
      assertEquals(tr.state.newerMessages.kind, "idle");
      assertEquals(f.requests.length, 0);
      assertNewerMessagesInvariant(tr.state, {
        inFlightReads: 0,
        pendingTimers: f.timers.pendingCount(),
      }, `bailed ${source} follow-up`);
    } finally {
      globalThis.queueMicrotask = original;
      f.stop();
    }
  });
}

Deno.test("returning to warm content.head catches up through held preview and paints the final reply", async () => {
  const f = directFixture();
  const tr = f.transcript;
  const first = userMsg("m1", 1);
  const final: Message = {
    id: "final",
    sessionID: "pilot",
    role: "assistant",
    replyTo: "m1",
    sourceOrder: 2,
    time: { created: 2, completed: 3 },
    agent: "build",
    model: { provider: "test", model: "test" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    interrupted: false,
    parts: [{
      kind: "text",
      id: "final-text",
      synthetic: false,
      blocks: [{
        b: "paragraph",
        inline: [{ i: "text", text: "The final reply" }],
      }],
    }],
  };
  try {
    tr.temperature("screen");
    await turns();
    await f.reply(f.requests.shift()!, [first], { epoch: "e1", seq: 5 });
    tr.temperature("warm");
    tr.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 9 },
      messageID: "final",
    });
    const states: string[] = [];
    const release = tr.subscribe((state) =>
      states.push(
        state.newerMessages.kind === "waiting"
          ? `waiting:${state.newerMessages.reason}`
          : state.newerMessages.kind,
      )
    );
    tr.temperature("screen");
    assert(states.includes("waiting:lane"));
    await turns();
    assertEquals(tr.state.newerMessages.kind, "loading");
    const request = f.requests.shift()!;
    tr.receive("server", {
      t: "load.chunk",
      request: request.ref,
      epoch: f.connection.viewEpoch,
      load: {
        id: request.ref.key,
        scope: { kind: "session-messages", sessionID: "pilot" },
        boundary: { kind: "page", limit: MESSAGE_PAGE_SIZE },
        generation: "pending",
        revision: 0,
        state: "loading",
      },
      data: {
        kind: "message-page",
        page: null,
        held: { generation: 0, items: [first, final] },
      },
    });
    assertEquals(tr.state.newerMessages.kind, "loading");
    assertEquals(
      tr.state.messageIDs,
      ["m1"],
      "clockless held rows cannot replace a clocked baseline",
    );
    await f.reply(request, [first, final], { epoch: "e1", seq: 9 });
    assertEquals(tr.state.newerMessages.kind, "idle");
    assertEquals(tr.state.behind, false);
    assert(tr.state.messageIDs.includes("final"));
    assert(
      JSON.stringify(tr.state.messagesByID.final).includes("The final reply"),
    );
    assert(states.indexOf("waiting:lane") < states.indexOf("loading"));
    assert(states.lastIndexOf("loading") < states.lastIndexOf("idle"));
    assertNewerMessagesInvariant(tr.state, {
      inFlightReads: 0,
      pendingTimers: f.timers.pendingCount(),
    }, "held final reply settled");
    release();
  } finally {
    f.stop();
  }
});

for (const trigger of ["wake", "prefetch", "harness", "head"] as const) {
  Deno.test(`stale local resume clears at ${trigger} and catches up without its deadline`, async () => {
    const f = makeFixture();
    const target = { sidecarId: "server", sessionID: "pilot" };
    const messages = [userMsg("m1", 1)];
    try {
      f.owner.setDemand({ sessions: [target], selected: target });
      await turns();
      await f.reply(f.requests.shift()!, messages, { epoch: "e1", seq: 5 });
      const tr = f.owner.get(target)!;
      if (trigger === "wake" || trigger === "prefetch") {
        f.owner.setDemand({ sessions: [target] });
      }
      f.connection.resumingTranscript = () => true;
      f.owner.receive("server", {
        t: "welcome",
        protocol: PROTOCOL_VERSION,
        transcriptResume: true,
        contentHead: true,
        messages: policy,
        requests: fixtureRequests(),
        sidecar: {
          version: "test",
          build: "test",
          instance: "inst-1",
          harness: { kind: "test", version: "1", url: "" },
        },
      }, true);
      f.owner.receive("server", {
        t: "content.head",
        sessionID: "pilot",
        clock: { epoch: "e1", seq: 8 },
        messageID: "m2",
      }, true);
      await turns();
      assertEquals(f.requests.length, 0);
      assertEquals(tr.state.newerMessages, {
        kind: "waiting",
        reason: "resume",
      });
      f.connection.resumingTranscript = () => false;
      if (trigger === "wake") {
        f.owner.setDemand({ sessions: [target], selected: target });
      } else if (trigger === "prefetch") {
        assert(tr.prefetchHead);
        void tr.prefetchHead();
      } else if (trigger === "harness") {
        tr.receive("server", { t: "harness", state: "reconnecting" });
        tr.receive("server", { t: "harness", state: "connected" });
      } else {
        tr.receive("server", {
          t: "content.head",
          sessionID: "pilot",
          clock: { epoch: "e1", seq: 9 },
          messageID: "m2",
        });
      }
      await turns();
      assertEquals(f.requests.length, 1);
      assertEquals(tr.state.newerMessages.kind, "loading");
      if (tr.state.temperature === "screen") {
        assertNewerMessagesInvariant(tr.state, {
          inFlightReads: 1,
          pendingTimers: f.timers.pendingCount(),
        }, `stale resume ${trigger} reading`);
      }
      await f.reply(f.requests.shift()!, [...messages, userMsg("m2", 2)], {
        epoch: "e1",
        seq: 9,
      });
      assertEquals(tr.state.behind, false);
      assertEquals(tr.state.newerMessages.kind, "idle");
      assert(tr.state.messageIDs.includes("m2"));
      assertNewerMessagesInvariant(tr.state, {
        inFlightReads: 0,
        pendingTimers: f.timers.pendingCount(),
      }, `stale resume ${trigger} settled`);
    } finally {
      f.stop();
    }
  });
}

Deno.test("isTranscriptResumingActive follows connection authority without inventing a resume", () => {
  for (const local of [false, true]) {
    for (const remote of [false, true, undefined]) {
      assertEquals(
        isTranscriptResumingActive(local, remote),
        local && remote !== false,
      );
    }
  }
});

Deno.test("reconcileSettledNewerMessages covers every settled decision and never idles an active behind screen", () => {
  const retry = () => Promise.resolve();
  const base: ReconcileSettledNewerInput = {
    current: { kind: "loading" },
    behind: true,
    temperature: "screen",
    selected: true,
    refused: false,
    deleted: false,
    resuming: false,
    hasPolicy: true,
    policyWaitReason: "policy",
    retryScheduled: false,
    retryAttempt: 0,
    retryCapped: false,
    hasPageError: false,
    retry,
  };
  const decide = (patch: Partial<ReconcileSettledNewerInput> = {}) =>
    reconcileSettledNewerMessages({ ...base, ...patch });
  assertEquals(decide(), { kind: "recover" });
  for (const flag of ["refused", "deleted"] as const) {
    assertEquals(decide({ [flag]: true }), { kind: "clear-behind" });
    assertEquals(decide({ [flag]: true, behind: false }), {
      kind: "set",
      state: { kind: "idle" },
    });
  }
  for (
    const patch of [
      { selected: false },
      { behind: false },
      { temperature: "warm" as const },
      { temperature: "cold" as const },
    ]
  ) {
    assertEquals(decide(patch), { kind: "set", state: { kind: "idle" } });
  }
  assertEquals(decide({ resuming: true }), {
    kind: "set",
    state: { kind: "waiting", reason: "resume" },
  });
  for (const reason of ["connection", "policy"] as const) {
    assertEquals(decide({ hasPolicy: false, policyWaitReason: reason }), {
      kind: "set",
      state: { kind: "waiting", reason },
    });
  }
  for (const patch of [{ retryCapped: true }, { hasPageError: true }]) {
    assertEquals(decide(patch), {
      kind: "set",
      state: { kind: "failed", failure: undefined, retry },
    });
    const failure = failureValue(
      new RequestFailure({
        code: "read.failed",
        retry: "none",
        diagnosticID: "settled",
      }),
    );
    assertEquals(
      decide({ ...patch, current: { kind: "failed", failure, retry } }),
      { kind: "set", state: { kind: "failed", failure, retry } },
    );
  }
  for (const attempt of [0, 3]) {
    assertEquals(decide({ retryScheduled: true, retryAttempt: attempt }), {
      kind: "set",
      state: {
        kind: "waiting",
        reason: "retry",
        attempt: Math.max(1, attempt),
      },
    });
  }
});

Deno.test("reconcileNewerPage pure rules cover every epoch, sequence, clockless, and mid-flight case", () => {
  const headE1Seq10 = {
    clock: { epoch: "e1", seq: 10 },
    messageID: "msg_absent_queued",
  };
  // Rule 1: same epoch, seq >= head -> up to date even if head.messageID is absent.
  assertEquals(
    reconcileNewerPage({
      serverHead: headE1Seq10,
      headAtStart: headE1Seq10,
      nextClock: { epoch: "e1", seq: 10 },
      epochsBeforeHead: new Set(["e1"]),
      readSentAfterHead: true,
      hasMessage: () => false,
    }),
    { kind: "up-to-date", serverHead: undefined, behind: false },
  );
  assertEquals(
    reconcileNewerPage({
      serverHead: headE1Seq10,
      headAtStart: headE1Seq10,
      nextClock: { epoch: "e1", seq: 12 },
      epochsBeforeHead: new Set(["e1"]),
      readSentAfterHead: true,
      hasMessage: () => false,
    }),
    { kind: "up-to-date", serverHead: undefined, behind: false },
  );

  // Rule 2: same epoch, seq < head -> lower seq never disproves a head -> keep head and retry.
  assertEquals(
    reconcileNewerPage({
      serverHead: headE1Seq10,
      headAtStart: headE1Seq10,
      nextClock: { epoch: "e1", seq: 8 },
      epochsBeforeHead: new Set(["e1"]),
      readSentAfterHead: true,
    }),
    { kind: "retry", serverHead: headE1Seq10, behind: true },
  );

  // Rule 3: head without a clock, unchanged since read began -> up to date.
  const clockless = { messageID: "msg_queued_absent" };
  assertEquals(
    reconcileNewerPage({
      serverHead: clockless,
      headAtStart: clockless,
      nextClock: { epoch: "e1", seq: 5 },
      epochsBeforeHead: new Set(["e1"]),
      readSentAfterHead: true,
      hasMessage: () => false,
    }),
    { kind: "up-to-date", serverHead: undefined, behind: false },
  );

  // Rule 4: other epoch, read sent after head, epoch unseen before head -> stream replaced -> up to date.
  const headE2 = { clock: { epoch: "e2", seq: 1 } };
  assertEquals(
    reconcileNewerPage({
      serverHead: headE2,
      headAtStart: headE2,
      nextClock: { epoch: "e3", seq: 1 },
      epochsBeforeHead: new Set(["e1"]),
      readSentAfterHead: true,
    }),
    { kind: "up-to-date", serverHead: undefined, behind: false },
  );

  // Rule 5: other epoch, page epoch was seen before head -> old page -> keep head and retry.
  assertEquals(
    reconcileNewerPage({
      serverHead: headE2,
      headAtStart: headE2,
      nextClock: { epoch: "e1", seq: 6 },
      epochsBeforeHead: new Set(["e1"]),
      readSentAfterHead: true,
    }),
    { kind: "retry", serverHead: headE2, behind: true },
  );

  // Rule 6: newer head arrived during the read -> read again (both clocked and clockless).
  const headE1Seq12 = { clock: { epoch: "e1", seq: 12 } };
  assertEquals(
    reconcileNewerPage({
      serverHead: headE1Seq12,
      headAtStart: headE1Seq10,
      nextClock: { epoch: "e1", seq: 10 },
      epochsBeforeHead: new Set(["e1"]),
      readSentAfterHead: false,
    }),
    { kind: "read-again", serverHead: headE1Seq12, behind: true },
  );
  assertEquals(
    reconcileNewerPage({
      serverHead: clockless,
      headAtStart: undefined,
      nextClock: { epoch: "e1", seq: 5 },
      epochsBeforeHead: new Set(["e1"]),
      readSentAfterHead: false,
      hasMessage: () => false,
    }),
    { kind: "read-again", serverHead: clockless, behind: true },
  );
});

Deno.test("isNewerReadInProgress treats loading and lane waits identically across supersession and prefetch", async () => {
  const retry = () => Promise.resolve();
  assertEquals(isNewerReadInProgress({ kind: "loading" }), true);
  assertEquals(
    isNewerReadInProgress({ kind: "waiting", reason: "lane" }),
    true,
  );
  assertEquals(
    isNewerReadInProgress({ kind: "waiting", reason: "retry" }),
    false,
  );
  assertEquals(
    isNewerReadInProgress({ kind: "waiting", reason: "resume" }),
    false,
  );
  assertEquals(
    isNewerReadInProgress({ kind: "waiting", reason: "policy" }),
    false,
  );
  assertEquals(
    isNewerReadInProgress({ kind: "waiting", reason: "connection" }),
    false,
  );
  assertEquals(isNewerReadInProgress({ kind: "idle" }), false);
  assertEquals(isNewerReadInProgress({ kind: "failed", retry }), false);

  // Even when a read is superseded while still waiting for its lane (before
  // reading() runs) and needsRecovery is false, decideSupersededReadResolution
  // clears waiting(lane) instead of returning noop and stranding it.
  assertEquals(
    decideSupersededReadResolution({
      witnessAdvanced: false,
      loading: false,
      loadingNewer: isNewerReadInProgress({ kind: "waiting", reason: "lane" }),
      hasContentOrBaseline: true,
      needsRecovery: false,
    }),
    { kind: "clear-loading-retained" },
  );

  // Real owner: acquire resolves superseded before reading() runs while behind.
  const timers = fakeTimers();
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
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
  Object.defineProperty(connection, "transcriptReadOutcomes", {
    configurable: true,
    get: () => true,
  });
  connectRequests(connection.rpc);
  connection.subscribe = () => {};
  let supersedeBeforeReading = false;
  const target = { sidecarId: "server", sessionID: "pilot" };
  const tr = createTranscript(
    target,
    () => connection,
    () => undefined,
    <T>(run: () => Promise<T>) => {
      if (supersedeBeforeReading) {
        supersedeBeforeReading = false;
        return Promise.resolve(
          supersededTranscript({
            owner: { sessionID: "pilot" },
            version: { generation: 0, revision: 0 },
            clock: { epoch: "e1", seq: 5 },
          }) as unknown as T,
        );
      }
      return run();
    },
    undefined,
    () => policy,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    timers.environment,
  );
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  try {
    tr.temperature("screen");
    await turns();
    replyRequest(
      connection.rpc,
      requests.shift()!,
      fixturePage("pilot", msgs, undefined, undefined, { epoch: "e1", seq: 5 }),
    );
    await turns();

    supersedeBeforeReading = true;
    tr.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 8 },
      messageID: "m3",
    });
    await turns();

    assertEquals(tr.state.newerMessages.kind, "waiting");
    assertEquals(
      tr.state.newerMessages.kind === "waiting" &&
        tr.state.newerMessages.reason,
      "retry",
    );
    assertNewerMessagesInvariant(
      tr.state,
      { inFlightReads: requests.length, pendingTimers: timers.pendingCount() },
      "superseded before reading() ran",
    );
  } finally {
    tr.stop();
    connection.rpc.close();
  }
});

Deno.test("isTranscriptRetryDelayCapped detects cap across fast and default retryms", () => {
  assertEquals(isTranscriptRetryDelayCapped(0, 1000), false);
  assertEquals(isTranscriptRetryDelayCapped(3, 1000), false);
  assertEquals(isTranscriptRetryDelayCapped(4, 1000), true);
  assertEquals(isTranscriptRetryDelayCapped(3, 200), false);
  assertEquals(isTranscriptRetryDelayCapped(4, 200), true);
  assertEquals(isTranscriptRetryDelayCapped(1, 5000), false);
  assertEquals(isTranscriptRetryDelayCapped(2, 5000), true);
});

Deno.test("same-epoch lower seq retries with backoff, turns into failed at cap while retrying, and clears on catch-up", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 10 },
      messageID: "m3",
    }, true);
    await turns();
    const tr = f.owner.get(pilot)!;
    assertEquals(tr.state.newerMessages.kind, "loading");
    assertEquals(f.requests.length, 1);

    // Lower seq never disproves the head: retries with backoff (waiting -> retry).
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 8 });
    assertEquals(tr.state.behind, true);
    assertEquals(tr.state.newerMessages.kind, "waiting");
    assertEquals(
      tr.state.newerMessages.kind === "waiting" &&
        tr.state.newerMessages.reason,
      "retry",
    );
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "after first lower-seq reply",
    );

    // Repeated lower-seq replies hit the delay cap -> state becomes failed with Retry,
    // while automatic retries continue behind it.
    for (let i = 0; i < 4; i++) {
      f.timers.advance(20_000);
      await turns();
      assertEquals(f.requests.length, 1);
      await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 8 });
    }
    assertEquals(tr.state.newerMessages.kind, "failed");
    assert(
      f.timers.pendingCount() > 0,
      "automatic retry stays armed behind failed",
    );
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "at backoff cap",
    );

    // Background retry runs without flickering out of failed, then clears to idle on seq >= 10.
    f.timers.advance(20_000);
    await turns();
    assertEquals(f.requests.length, 1);
    assertEquals(tr.state.newerMessages.kind, "failed");
    await f.reply(f.requests.shift()!, [...msgs, userMsg("m3", 3)], {
      epoch: "e1",
      seq: 10,
    });
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "after catching up",
    );
  } finally {
    f.stop();
  }
});

Deno.test("page from epoch seen before head retries until caught up; unseen replacement epoch settles to idle", async () => {
  // 2a: baseline in e1, head in e2, page returns old epoch e1 -> keep head and retry.
  {
    const f = makeFixture();
    const pilot = { sidecarId: "server", sessionID: "pilot" };
    const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
    try {
      f.owner.setDemand({ sessions: [pilot], selected: pilot });
      await turns();
      await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

      f.owner.receive("server", {
        t: "content.head",
        sessionID: "pilot",
        clock: { epoch: "e2", seq: 1 },
        messageID: "m3",
      }, true);
      await turns();
      await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 6 });

      const tr = f.owner.get(pilot)!;
      assertEquals(tr.state.behind, true);
      assertEquals(tr.state.newerMessages.kind, "waiting");
      assertNewerMessagesInvariant(
        tr.state,
        {
          inFlightReads: f.requests.length,
          pendingTimers: f.timers.pendingCount(),
        },
        "old epoch before head",
      );

      f.timers.advance(500);
      await turns();
      assertEquals(f.requests.length, 1);
      await f.reply(f.requests.shift()!, [...msgs, userMsg("m3", 3)], {
        epoch: "e2",
        seq: 1,
      });
      assertEquals(tr.state.behind, false);
      assertEquals(tr.state.newerMessages.kind, "idle");
    } finally {
      f.stop();
    }
  }

  // 2b: baseline in e1, head in e2, read sent after head returns unseen epoch e3 -> stream replaced -> idle.
  {
    const f = makeFixture();
    const pilot = { sidecarId: "server", sessionID: "pilot" };
    const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
    try {
      f.owner.setDemand({ sessions: [pilot], selected: pilot });
      await turns();
      await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

      f.owner.receive("server", {
        t: "content.head",
        sessionID: "pilot",
        clock: { epoch: "e2", seq: 1 },
        messageID: "m3",
      }, true);
      await turns();
      await f.reply(f.requests.shift()!, msgs, { epoch: "e3", seq: 1 });

      const tr = f.owner.get(pilot)!;
      assertEquals(tr.state.behind, false);
      assertEquals(tr.state.newerMessages.kind, "idle");
      assertNewerMessagesInvariant(
        tr.state,
        {
          inFlightReads: f.requests.length,
          pendingTimers: f.timers.pendingCount(),
        },
        "unseen replacement epoch",
      );
    } finally {
      f.stop();
    }
  }
});

Deno.test("clocked head for unmaterialized queued/hidden/remapped message settles at seq >= head and retries at seq < head", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const msgs = [userMsg("m1", 1)];
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 6 },
      messageID: "msg_queued_unmaterialized",
    }, true);
    await turns();
    assertEquals(f.requests.length, 1);

    // Lower seq (seq 5 < 6) must retry, not silently sit idle.
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });
    const tr = f.owner.get(pilot)!;
    assertEquals(tr.state.behind, true);
    assertEquals(tr.state.newerMessages.kind, "waiting");
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "lower seq retries",
    );

    // Once the page reaches seq 6 (even without msg_queued_unmaterialized), transcript is up to date.
    f.timers.advance(500);
    await turns();
    assertEquals(f.requests.length, 1);
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 6 });
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "at seq >= head with absent messageID",
    );
  } finally {
    f.stop();
  }
});

Deno.test("clockless head never borrows an older head's clock and clears once a covering read settles", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 7 },
      messageID: "m3",
    }, true);
    await turns();
    assertEquals(f.requests.length, 1);

    // Clockless head arrives mid-flight: must NOT inherit e1:7 clock.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      messageID: "msg_hidden_record",
    }, true);
    await turns();
    const tr = f.owner.get(pilot)!;
    assertEquals(tr.state.serverHead?.clock, undefined);

    // First read settles at seq 6 -> follow-up catch-up covers the clockless head.
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 6 });
    assertEquals(f.requests.length, 1);

    // Covering read settles at seq 6 without msg_hidden_record -> up to date.
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 6 });
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "after covering read",
    );
  } finally {
    f.stop();
  }
});

Deno.test("head-repair settling with a mid-flight clockless or clocked head triggers follow-up catch-up and settles", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 }, {
      older: undefined as unknown as null,
    });
    await turns();
    const tr = f.owner.get(pilot)!;
    if (f.requests.length === 0) {
      void tr.older();
      await turns();
    }
    assertEquals(f.requests.length, 1, "expected head-repair read in flight");

    // Mid-flight clockless head for an unmaterialized message arrives during head-repair.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      messageID: "msg_queued_never_in_page",
    }, true);
    await turns();

    // Head-repair settles -> immediately triggers follow-up catch-up (never sits idle behind).
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 }, {
      older: null,
    });
    assertEquals(
      f.requests.length,
      1,
      "head-repair with mid-flight head must follow up with catch-up",
    );
    assertEquals(tr.state.newerMessages.kind, "loading");
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "during follow-up catch-up",
    );

    // Covering catch-up settles -> clears clockless head to idle.
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 }, {
      older: null,
    });
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "after follow-up catch-up",
    );
  } finally {
    f.stop();
  }
});

Deno.test("missing policy/connection enters waiting(policy|connection) and wakes automatically on welcome", async () => {
  let currentPolicy: MessagePolicy | undefined = policy;
  let isConnected = true;
  const f = makeFixture({
    policy: () => currentPolicy,
    connected: () => isConnected,
  });
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

    // Policy missing while disconnected -> waiting("connection").
    currentPolicy = undefined;
    isConnected = false;
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 8 },
      messageID: "m3",
    }, true);
    await turns();
    const tr = f.owner.get(pilot)!;
    assertEquals(tr.state.newerMessages, {
      kind: "waiting",
      reason: "connection",
    });
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
        awaitingPolicyOrConnection: true,
      },
      "disconnected/no policy",
    );

    // Welcome brings policy back and wakes automatically.
    currentPolicy = policy;
    isConnected = true;
    f.owner.receive("server", {
      t: "welcome",
      protocol: PROTOCOL_VERSION,
      transcriptResume: true,
      contentHead: true,
      messages: policy,
      requests: fixtureRequests(),
      sidecar: {
        version: "test",
        build: "test",
        instance: "inst-1",
        harness: { kind: "test", version: "1", url: "" },
      },
    }, true);
    await turns();
    assertEquals(f.requests.length, 1);
    await f.reply(f.requests.shift()!, [...msgs, userMsg("m3", 3)], {
      epoch: "e1",
      seq: 8,
    });
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
  } finally {
    f.stop();
  }
});

Deno.test("deleted entry early return settles newerMessages to idle", async () => {
  let deleted = false;
  const f = makeFixture({
    entry: (_sidecar, id) =>
      deleted && id === "pilot"
        ? ({
          id: "pilot",
          directory: "/p",
          title: "Pilot",
          timeCreated: 1,
          timeUpdated: 2,
          deleted: true,
        } as unknown as IndexEntry)
        : undefined,
  });
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

    deleted = true;
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 8 },
      messageID: "m3",
    }, true);
    await turns();

    const tr = f.owner.get(pilot)!;
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "deleted entry",
    );
  } finally {
    f.stop();
  }
});

Deno.test("refused session early return settles behind=false and newerMessages=idle", async () => {
  const timers = fakeTimers();
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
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
  connection.subscribe = () => {};
  const verdicts = createSessionVerdicts(() => undefined);
  const target = { sidecarId: "server", sessionID: "pilot" };
  const tr = createTranscript(
    target,
    () => connection,
    () => undefined,
    (run) => run(),
    undefined,
    () => policy,
    undefined,
    undefined,
    undefined,
    undefined,
    verdicts,
    undefined,
    undefined,
    timers.environment,
  );
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  try {
    tr.temperature("screen");
    await turns();
    replyRequest(
      connection.rpc,
      requests.shift()!,
      fixturePage("pilot", msgs, undefined, undefined, { epoch: "e1", seq: 5 }),
    );
    await turns();

    verdicts.refuse(
      target,
      new RequestFailure({
        code: "session.missing",
        retry: "none",
        diagnosticID: "diag-refused",
      }),
    );

    tr.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 8 },
      messageID: "m3",
    });
    await turns();

    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
    assertNewerMessagesInvariant(
      tr.state,
      { inFlightReads: requests.length, pendingTimers: timers.pendingCount() },
      "refused session",
    );
  } finally {
    tr.stop();
    connection.rpc.close();
  }
});

Deno.test("unanswered transcript.resume waits with existing deadline timer then takes resume-miss path", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

    f.connection.resumingTranscript = () => true;
    f.owner.receive("server", {
      t: "welcome",
      protocol: PROTOCOL_VERSION,
      transcriptResume: true,
      contentHead: true,
      messages: policy,
      requests: fixtureRequests(),
      sidecar: {
        version: "test",
        build: "test",
        instance: "inst-1",
        harness: { kind: "test", version: "1", url: "" },
      },
    }, true);
    await turns();

    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 8 },
      messageID: "m3",
    }, true);
    await turns();

    const tr = f.owner.get(pilot)!;
    assertEquals(tr.state.newerMessages, {
      kind: "waiting",
      reason: "resume",
    });
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "waiting for resume",
    );

    // After the shared client deadline passes with no transcript.resume, resumeMiss() fires.
    f.timers.advance(TRANSCRIPT_READ_DEADLINE_MS);
    await turns();
    assertEquals(f.requests.length, 1);
    await f.reply(f.requests.shift()!, [...msgs, userMsg("m3", 3)], {
      epoch: "e1",
      seq: 8,
    });
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
  } finally {
    f.stop();
  }
});

Deno.test("superseded read on cached preview (hasBaseline=false) while behind schedules recovery", async () => {
  const storage = createMemoryCacheStorage();
  const cache = new LocalCache("http://example.test", {
    storage,
    principalStore: { getItem: () => "fixture", setItem() {} },
  });
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  await cache.saveTranscript("pilot", msgs, {
    info: {
      id: "pilot",
      directory: "/p",
      projectID: "p",
      title: "Pilot",
      archived: false,
      time: { created: 1, updated: 2 },
    },
  });
  await cache.loadTranscript("pilot");

  const f = makeFixture({ cache });
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    const tr = f.owner.get(pilot)!;
    assertEquals(tr.state.syncState, "cached");
    assertEquals(f.requests.length, 1);

    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 8 },
      messageID: "m3",
    }, true);
    await turns();

    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      supersededTranscript({
        owner: { sessionID: "pilot" },
        version: { generation: 0, revision: 0 },
        clock: { epoch: "e1", seq: 5 },
      }),
    );
    await turns();
    assertEquals(f.requests.length, 1);

    // Second superseded with same witness while hasBaseline=false -> schedules recovery.
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      supersededTranscript({
        owner: { sessionID: "pilot" },
        version: { generation: 0, revision: 0 },
        clock: { epoch: "e1", seq: 5 },
      }),
    );
    await turns();

    assertEquals(tr.state.newerMessages.kind, "waiting");
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "superseded cached preview",
    );

    f.timers.advance(500);
    await turns();
    assertEquals(f.requests.length, 1);
    await f.reply(f.requests.shift()!, [...msgs, userMsg("m3", 3)], {
      epoch: "e1",
      seq: 8,
    });
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
  } finally {
    f.stop();
  }
});

Deno.test("missing=true with no pendingRecovery wakes immediately once policy returns", async () => {
  let currentPolicy: MessagePolicy | undefined = policy;
  const f = makeFixture({ policy: () => currentPolicy });
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

    currentPolicy = undefined;
    f.owner.receive("server", {
      t: "transcript.invalidated",
      sessionID: "pilot",
      version: { generation: 1, revision: 0 },
    }, true);
    await turns();
    assertEquals(f.requests.length, 0);

    // Policy returns and content.head arrives -> recovers immediately instead of sitting idle.
    currentPolicy = policy;
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 9 },
      messageID: "m3",
    }, true);
    await turns();

    const tr = f.owner.get(pilot)!;
    assertEquals(f.requests.length, 1);
    assertEquals(tr.state.newerMessages.kind, "loading");
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "recovery after policy returns",
    );

    await f.reply(f.requests.shift()!, [...msgs, userMsg("m3", 3)], {
      epoch: "e1",
      seq: 9,
    }, {
      version: { generation: 1, revision: 0 },
    });
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
  } finally {
    f.stop();
  }
});

Deno.test("superseded catch-up interrupted by welcome(resuming=true) transitions cleanly to waiting(resume) with deadline timer", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 9 },
      messageID: "m3",
    }, true);
    await turns();
    const catchupReq = f.requests.shift()!;
    assert(catchupReq);

    const originalQueueMicrotask = globalThis.queueMicrotask;
    let welcomeDelivered = false;
    globalThis.queueMicrotask = (cb: VoidFunction) => {
      originalQueueMicrotask(() => {
        if (!welcomeDelivered) {
          welcomeDelivered = true;
          f.connection.resumingTranscript = () => true;
          f.owner.receive("server", {
            t: "welcome",
            protocol: PROTOCOL_VERSION,
            transcriptResume: true,
            contentHead: true,
            messages: policy,
            requests: fixtureRequests(),
            sidecar: {
              version: "test",
              build: "test",
              instance: "inst-1",
              harness: { kind: "test", version: "1", url: "" },
            },
          }, true);
        }
        cb();
      });
    };
    try {
      replyRequest(
        f.connection.rpc,
        catchupReq,
        supersededTranscript({
          owner: { sessionID: "pilot" },
          version: { generation: 0, revision: 1 },
          clock: { epoch: "e1", seq: 9 },
        }),
      );
      await turns();
    } finally {
      globalThis.queueMicrotask = originalQueueMicrotask;
    }

    const tr = f.owner.get(pilot)!;
    assertEquals(f.requests.length, 0);
    assertEquals(tr.state.loadingNewer, false);
    assertEquals(tr.state.newerMessages, { kind: "waiting", reason: "resume" });
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "after welcome(resuming=true)",
    );

    // Unanswered resume deadline fires and catches up.
    f.timers.advance(TRANSCRIPT_READ_DEADLINE_MS);
    await turns();
    assertEquals(f.requests.length, 1);
    await f.reply(f.requests.shift()!, [...msgs, userMsg("m3", 3)], {
      epoch: "e1",
      seq: 9,
    });
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
  } finally {
    f.stop();
  }
});

Deno.test("opening session goes first while selected waits for lane, then selected is admitted on settle, fail, or drop", async () => {
  for (const mode of ["settle", "fail", "drop"] as const) {
    const f = makeFixture();
    const pilot = { sidecarId: "server", sessionID: "pilot" };
    const incoming = { sidecarId: "server", sessionID: "incoming" };
    const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
    try {
      f.owner.setDemand({ sessions: [pilot, incoming], selected: pilot });
      await turns();
      await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

      f.owner.setDemand({
        sessions: [pilot, incoming],
        selected: pilot,
        incoming,
      });
      await turns();
      assertEquals(f.requests.length, 1);
      assertEquals(
        (f.requests[0].params as { sessionID: string }).sessionID,
        "incoming",
      );

      // content.head arrives for pilot while incoming owns the foreground lane.
      f.owner.receive("server", {
        t: "content.head",
        sessionID: "pilot",
        clock: { epoch: "e1", seq: 9 },
        messageID: "m3",
      }, true);
      await turns();

      const tr = f.owner.get(pilot)!;
      const pilotReads = () =>
        f.requests.filter((r) =>
          (r.params as { sessionID: string }).sessionID === "pilot"
        );
      assertEquals(pilotReads().length, 0);
      assertEquals(tr.state.newerMessages, { kind: "waiting", reason: "lane" });
      assertNewerMessagesInvariant(
        tr.state,
        {
          inFlightReads: pilotReads().length,
          pendingTimers: f.timers.pendingCount(),
          laneBlocked: true,
        },
        `(${mode}) while incoming owns lane`,
      );

      // Release incoming via settle, fail, or drop -> pilot's queued read must be admitted!
      const incomingReq = f.requests.shift()!;
      if (mode === "settle") {
        await f.reply(incomingReq, [], { epoch: "e2", seq: 1 });
      } else if (mode === "fail") {
        replyRequest(f.connection.rpc, incomingReq, undefined, {
          code: "native.unavailable",
          retry: "new-intent",
          diagnosticID: "diag-incoming-fail",
        });
        await turns();
      } else {
        f.owner.setDemand({ sessions: [pilot], selected: pilot });
        await turns();
      }

      assertEquals(
        pilotReads().length,
        1,
        `pilot read must be admitted after incoming ${mode}`,
      );
      assertEquals(tr.state.newerMessages.kind, "loading");
      await f.reply(pilotReads()[0], [...msgs, userMsg("m3", 3)], {
        epoch: "e1",
        seq: 9,
      });
      assertEquals(tr.state.behind, false);
      assertEquals(tr.state.newerMessages.kind, "idle");
    } finally {
      f.stop();
    }
  }
});

Deno.test("repeated transient failures reach cap -> failed with Retry while automatic retries continue; Retry, live catch-up, new head, and selection read/clear", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const other = { sidecarId: "server", sessionID: "other" };
  const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
  try {
    f.owner.setDemand({ sessions: [pilot, other], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 9 },
      messageID: "m3",
    }, true);
    await turns();

    const tr = f.owner.get(pilot)!;
    // Fail 5 attempts (attempts 0..4 reach delay cap on attempt 4 for retryms=200).
    for (let attempt = 0; attempt < 5; attempt++) {
      const req = f.requests.shift();
      assert(req, `expected attempt ${attempt}`);
      replyRequest(f.connection.rpc, req, undefined, {
        code: "native.unavailable",
        retry: "same-intent",
        diagnosticID: `diag-${attempt}`,
      });
      await turns();
      if (attempt < 4) {
        assertEquals(tr.state.newerMessages.kind, "waiting");
        f.timers.advance(20_000);
        await turns();
      }
    }

    // At the cap: state is failed with Retry, pageError stays undefined, and automatic retry is still armed.
    assertEquals(tr.state.newerMessages.kind, "failed");
    assertEquals(tr.state.pageError, undefined);
    assert(
      f.timers.pendingCount() > 0,
      "automatic retry continues behind failed",
    );
    assertNewerMessagesInvariant(
      tr.state,
      {
        inFlightReads: f.requests.length,
        pendingTimers: f.timers.pendingCount(),
      },
      "at delay cap",
    );

    // 1. Clicking Retry reads immediately and shows loading.
    assert(tr.state.newerMessages.kind === "failed");
    void tr.state.newerMessages.retry();
    await turns();
    assertEquals(f.requests.length, 1);
    assertEquals(tr.state.newerMessages.kind, "loading");

    // Fail again back to cap, then verify selecting the session reads at once.
    for (let attempt = 0; attempt < 5; attempt++) {
      const req = f.requests.shift()!;
      replyRequest(f.connection.rpc, req, undefined, {
        code: "native.unavailable",
        retry: "same-intent",
        diagnosticID: `diag-b-${attempt}`,
      });
      await turns();
      if (attempt < 4) {
        f.timers.advance(20_000);
        await turns();
      }
    }
    assertEquals(tr.state.newerMessages.kind, "failed");

    // 2. Switching away and selecting the session reads at once.
    f.owner.setDemand({ sessions: [pilot, other], selected: other });
    await turns();
    while (f.requests.length) {
      await f.reply(f.requests.shift()!, [], { epoch: "e2", seq: 1 });
    }
    f.owner.setDemand({ sessions: [pilot, other], selected: pilot });
    await turns();
    assertEquals(f.requests.length, 1);
    assertEquals(tr.state.newerMessages.kind, "loading");

    // 3. Settle back to failed, then verify a live content message closing the gap clears failed -> idle.
    for (let attempt = 0; attempt < 5; attempt++) {
      const req = f.requests.shift()!;
      replyRequest(f.connection.rpc, req, undefined, {
        code: "native.unavailable",
        retry: "same-intent",
        diagnosticID: `diag-c-${attempt}`,
      });
      await turns();
      if (attempt < 4) {
        f.timers.advance(20_000);
        await turns();
      }
    }
    assertEquals(tr.state.newerMessages.kind, "failed");

    // First settle baseline at seq 8 (still behind seq 9) so live frame seq 9 advances contiguously.
    f.timers.advance(20_000);
    await turns();
    await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 8 });
    assertEquals(tr.state.newerMessages.kind, "failed");
    f.owner.receive("server", {
      t: "content",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 9 },
      event: { op: "message.upsert", message: userMsg("m3", 3) },
    }, true);
    await turns();
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
  } finally {
    f.stop();
  }
});

Deno.test("queued prompt in a quiet session (no streaming reply) settles cleanly instead of sticking behind", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const earlier = userMsg("msg_u0", 1);
  const queued = userMsg("msg_queued_1", 2, "pilot", {
    queued: true,
    text: "Next task once idle",
  });
  try {
    assert(
      ledgerLabel({ phase: "accepted", evidence: "native-inbox" }, "queue")
        ?.includes("queue"),
    );

    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, [earlier, queued], {
      epoch: "e1",
      seq: 5,
    });

    const tr = f.owner.get(pilot)!;
    // With only a queued prompt and no streaming reply, liveStreaming is false.
    assertEquals(activeProgressRecord(tr.state), undefined);

    // 1. Head for an unmaterialized/queued record at seq 6 -> page at seq 6 settles
    //    up to date even if that message is absent from page.items.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 6 },
      messageID: "msg_queued_unmaterialized",
    }, true);
    await turns();
    assertEquals(tr.state.newerMessages.kind, "loading");
    await f.reply(f.requests.shift()!, [earlier, queued], {
      epoch: "e1",
      seq: 6,
    });
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");

    // 2. Lower seq (6 < head 7) retries -> fails at cap with Retry -> Retry loads and clears.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 7 },
      messageID: "msg_queued_1",
    }, true);
    await turns();
    for (let i = 0; i < 5; i++) {
      await f.reply(f.requests.shift()!, [earlier, queued], {
        epoch: "e1",
        seq: 6,
      });
      if (i < 4) {
        assertEquals(tr.state.newerMessages.kind, "waiting");
        f.timers.advance(20_000);
        await turns();
      }
    }
    assertEquals(tr.state.newerMessages.kind, "failed");
    assert(tr.state.newerMessages.kind === "failed");
    void tr.state.newerMessages.retry();
    await turns();
    assertEquals(tr.state.newerMessages.kind, "loading");
    await f.reply(f.requests.shift()!, [earlier, queued], {
      epoch: "e1",
      seq: 7,
    });
    assertEquals(tr.state.behind, false);
    assertEquals(tr.state.newerMessages.kind, "idle");
  } finally {
    f.stop();
  }
});

Deno.test("head repair with a held follow-up catch-up lets bridge wait without failing catch-up", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const olderMsgs = Array.from(
    { length: 10 },
    (_, i) => userMsg(`old_${i}`, i + 1),
  );
  const newerMsgs = Array.from(
    { length: 10 },
    (_, i) => userMsg(`new_${i}`, i + 20),
  );
  const latestMsg = userMsg("new_10", 30);
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    // Initial load with unknown older cursor so older() triggers head-repair.
    await f.reply(f.requests.shift()!, olderMsgs, { epoch: "e1", seq: 10 }, {
      older: undefined as unknown as null,
    });
    await turns();
    const tr = f.owner.get(pilot)!;
    if (f.requests.length === 0) {
      void tr.older();
      await turns();
    }
    assertEquals(f.requests.length, 1, "expected head-repair read");

    // Mid-flight head arrives during head-repair.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 12 },
      messageID: latestMsg.id,
    }, true);
    await turns();

    // Head-repair settles disjoint from olderMsgs (creating a gap!) and still behind seq 12.
    // Its .then(() => owner.bridge()) must wait for the follow-up catch-up instead of displacing it.
    await f.reply(f.requests.shift()!, newerMsgs, { epoch: "e1", seq: 11 }, {
      older: "cur-gap",
    });

    const catchupReq = f.requests.find((r) =>
      !(r.params as { before?: string }).before
    );
    const bridgeReqsBefore = f.requests.filter((r) =>
      !!(r.params as { before?: string }).before
    );
    assert(catchupReq, "follow-up catch-up must be in flight");
    assertEquals(
      bridgeReqsBefore.length,
      0,
      "bridge read must wait until held catch-up settles",
    );

    // Complete held catch-up -> must succeed with no pageError, then bridge runs.
    f.requests.splice(f.requests.indexOf(catchupReq), 1);
    await f.reply(catchupReq, [...newerMsgs, latestMsg], {
      epoch: "e1",
      seq: 12,
    }, { older: "cur-gap" });
    assertEquals(tr.state.pageError, undefined);
    assertEquals(tr.state.behind, false);

    const bridgeReq = f.requests.find((r) =>
      (r.params as { before?: string }).before === "cur-gap"
    );
    assert(bridgeReq, "waiting bridge read must run once catch-up settles");
    f.requests.splice(f.requests.indexOf(bridgeReq), 1);
    await f.reply(bridgeReq, olderMsgs, { epoch: "e1", seq: 12 }, {
      older: null,
    });
    assertEquals(tr.state.pageError, undefined);
    assertEquals(tr.state.gaps.length, 0);
  } finally {
    f.stop();
  }
});

Deno.test("older() and bridge() during a held catch-up wait with paging shown, then load without failing catch-up", async () => {
  // Scrolling up (older()) during a held catch-up.
  {
    const f = makeFixture();
    const pilot = { sidecarId: "server", sessionID: "pilot" };
    const page1 = Array.from(
      { length: 25 },
      (_, i) => userMsg(`m_${i + 10}`, i + 10),
    );
    const page0 = Array.from({ length: 10 }, (_, i) => userMsg(`m_${i}`, i));
    const latest = userMsg("m_60", 60);
    try {
      f.owner.setDemand({ sessions: [pilot], selected: pilot });
      await turns();
      await f.reply(f.requests.shift()!, page1, { epoch: "e1", seq: 20 }, {
        items: page1,
        older: "cur-1",
      });

      const tr = f.owner.get(pilot)!;
      // Start catch-up and hold it on the wire.
      f.owner.receive("server", {
        t: "content.head",
        sessionID: "pilot",
        clock: { epoch: "e1", seq: 21 },
        messageID: latest.id,
      }, true);
      await turns();
      assertEquals(f.requests.length, 1);
      const catchupReq = f.requests.shift()!;
      assertEquals(
        (catchupReq.params as { before?: string }).before,
        undefined,
      );

      // User scrolls up during the held catch-up.
      const olderPromise = tr.older();
      await turns();
      assertEquals(
        tr.state.paging,
        true,
        "paging must show while older() waits for catch-up",
      );
      assertEquals(
        f.requests.length,
        0,
        "older() must wait for running catch-up instead of displacing boundaryRead",
      );

      // Catch-up settles -> no pageError, then older read runs and loads page0.
      await f.reply(catchupReq, [...page1, latest], { epoch: "e1", seq: 21 }, {
        items: [...page1, latest],
        older: "cur-1",
      });
      assertEquals(tr.state.pageError, undefined);
      assertEquals(tr.state.behind, false);
      assertEquals(f.requests.length, 1);
      const olderReq = f.requests.shift()!;
      assertEquals((olderReq.params as { before?: string }).before, "cur-1");

      await f.reply(olderReq, page0, { epoch: "e1", seq: 21 }, { older: null });
      await olderPromise;
      assertEquals(tr.state.paging, false);
      assertEquals(tr.state.pageError, undefined);
      assert(tr.state.messagesByID["m_0"], "older messages must load");
      assert(tr.state.messagesByID[latest.id], "newer message must remain");
    } finally {
      f.stop();
    }
  }

  // Explicit bridge() during a held catch-up.
  {
    const f = makeFixture();
    const pilot = { sidecarId: "server", sessionID: "pilot" };
    const early = Array.from(
      { length: 10 },
      (_, i) => userMsg(`e_${i}`, i + 1),
    );
    const mid = Array.from(
      { length: 10 },
      (_, i) => userMsg(`mid_${i}`, i + 20),
    );
    const latest = userMsg("mid_10", 30);
    try {
      f.owner.setDemand({ sessions: [pilot], selected: pilot });
      await turns();
      await f.reply(f.requests.shift()!, early, { epoch: "e1", seq: 10 }, {
        older: null,
      });
      // Disjoint refetch creates a gap while remaining at >= 20 total messages.
      const tr = f.owner.get(pilot)!;
      void tr.refetch();
      await turns();
      await f.reply(f.requests.shift()!, mid, { epoch: "e1", seq: 20 }, {
        older: "cur-gap",
      });
      // Drain any automatic bridge from reconcileNewest by holding? Wait: let's test
      // explicit bridge when gaps exist and a catch-up is held.
      if (f.requests.length) {
        // Fail the automatic bridge transiently or reply disjoint? Even simpler:
        // keep the gap by replying with a second non-overlapping chunk or cancel.
        const autoBridge = f.requests.shift()!;
        replyRequest(f.connection.rpc, autoBridge, undefined, {
          code: "fixture.fail",
          retry: "new-intent",
          diagnosticID: "diag-gap",
        });
        await turns();
      }
      assert(tr.state.gaps.length > 0, "expected a gap to bridge");
      const gapKey = tr.state.gaps[0].key;

      // Start catch-up and hold it.
      f.owner.receive("server", {
        t: "content.head",
        sessionID: "pilot",
        clock: { epoch: "e1", seq: 21 },
        messageID: latest.id,
      }, true);
      await turns();
      const catchupReq = f.requests.shift()!;
      assertEquals(
        (catchupReq.params as { before?: string }).before,
        undefined,
      );

      // Call bridge(gapKey) while catch-up is held.
      const bridgePromise = tr.bridge(gapKey);
      await turns();
      assertEquals(tr.state.paging, true);
      assertEquals(
        f.requests.length,
        0,
        "bridge() must wait for held catch-up",
      );

      // Complete catch-up -> bridge runs next and closes the gap.
      await f.reply(catchupReq, [...mid, latest], { epoch: "e1", seq: 21 }, {
        older: "cur-gap",
      });
      assertEquals(tr.state.pageError, undefined);
      assertEquals(f.requests.length, 1);
      const bridgeReq = f.requests.shift()!;
      assertEquals((bridgeReq.params as { before?: string }).before, "cur-gap");
      await f.reply(bridgeReq, early, { epoch: "e1", seq: 21 }, {
        older: null,
      });
      await bridgePromise;
      assertEquals(tr.state.paging, false);
      assertEquals(tr.state.gaps.length, 0);
      assertEquals(tr.state.pageError, undefined);
    } finally {
      f.stop();
    }
  }
});

Deno.test("older: null control sends no older read when exhausted before or after held catch-up", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const page1 = Array.from({ length: 20 }, (_, i) => userMsg(`m_${i}`, i));
  const latest = userMsg("m_20", 20);
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, page1, { epoch: "e1", seq: 20 }, {
      older: null,
    });

    const tr = f.owner.get(pilot)!;
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 21 },
      messageID: latest.id,
    }, true);
    await turns();
    const catchupReq = f.requests.shift()!;

    // Calling older() on an exhausted (older: null) transcript during catch-up does nothing.
    await tr.older();
    assertEquals(tr.state.paging, false);
    assertEquals(f.requests.length, 0);

    await f.reply(catchupReq, [...page1, latest], { epoch: "e1", seq: 21 }, {
      older: null,
    });
    assertEquals(f.requests.length, 0);
    assertEquals(tr.state.pageError, undefined);
    assertEquals(tr.state.exhausted, true);
  } finally {
    f.stop();
  }
});

Deno.test("catch-up failing for real while older() waits keeps its own failure and older() still runs", async () => {
  const f = makeFixture();
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const page1 = Array.from(
    { length: 25 },
    (_, i) => userMsg(`m_${i + 10}`, i + 10),
  );
  const page0 = Array.from({ length: 10 }, (_, i) => userMsg(`m_${i}`, i));
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, page1, { epoch: "e1", seq: 20 }, {
      items: page1,
      older: "cur-1",
    });

    const tr = f.owner.get(pilot)!;
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 21 },
      messageID: "m_35",
    }, true);
    await turns();
    const catchupReq = f.requests.shift()!;

    // User scrolls up while catch-up is held.
    const olderPromise = tr.older();
    await turns();
    assertEquals(tr.state.paging, true);
    assertEquals(f.requests.length, 0);

    // Catch-up fails with a real non-transient failure.
    replyRequest(f.connection.rpc, catchupReq, undefined, {
      code: "fixture.boom",
      retry: "new-intent",
      diagnosticID: "diag-catchup-boom",
    });
    await turns();

    // Catch-up failure is preserved, AND the waiting older read now runs!
    const errCode = (value: TranscriptState["pageError"]) =>
      typeof value === "object" && value !== null
        ? value.failure?.value.code
        : undefined;
    assertEquals(errCode(tr.state.pageError), "fixture.boom");
    assertEquals(f.requests.length, 1);
    const olderReq = f.requests.shift()!;
    assertEquals((olderReq.params as { before?: string }).before, "cur-1");

    await f.reply(olderReq, page0, { epoch: "e1", seq: 20 }, { older: null });
    await olderPromise;
    assertEquals(tr.state.paging, false);
    assert(
      tr.state.messagesByID["m_0"],
      "waiting older read still loaded page0",
    );
    assertEquals(
      errCode(tr.state.pageError),
      "fixture.boom",
      "catch-up's real failure must stay visible",
    );
  } finally {
    f.stop();
  }
});

Deno.test("displaced newest read resolves as superseded, never as a page error", () => {
  const witness = {
    owner: { sessionID: "pilot" },
    version: { generation: 0, revision: 0 },
    clock: { epoch: "e1", seq: 5 },
  };
  assertEquals(
    boundaryReadReplacementOutcome({
      aborted: false,
      reason: undefined,
      before: undefined,
      witness,
    }),
    supersededTranscript(witness),
  );
  // Aborted newest reads and displaced older reads still surface failed/AbortError.
  assertEquals(
    boundaryReadReplacementOutcome({
      aborted: true,
      reason: new DOMException("Aborted", "AbortError"),
      before: undefined,
      witness,
    }).kind,
    "failed",
  );
  assertEquals(
    boundaryReadReplacementOutcome({
      aborted: false,
      reason: undefined,
      before: "cur-1",
      witness,
    }).kind,
    "failed",
  );
});

Deno.test("decideScreenWake distinguishes selection from unchanged-temperature updates", () => {
  const base = {
    selectedNow: false,
    resuming: false,
    fetching: false,
    retryScheduled: false,
    hasPendingRecovery: false,
    missing: false,
    behind: true,
    hasPageError: false,
    hasPolicy: true,
  };
  // Unchanged temperature with armed retry or pending recovery does nothing.
  assertEquals(decideScreenWake({ ...base, retryScheduled: true }), "noop");
  assertEquals(
    decideScreenWake({ ...base, hasPendingRecovery: true }),
    "noop",
  );
  // Unchanged temperature starts catchup only when nothing runs and nothing is scheduled.
  assertEquals(decideScreenWake(base), "catchup");
  // Changing to "screen" (selecting the session) reads at once and resets backoff.
  assertEquals(
    decideScreenWake({ ...base, selectedNow: true, retryScheduled: true }),
    "catchup-reset",
  );
  assertEquals(
    decideScreenWake({
      ...base,
      selectedNow: true,
      missing: true,
      hasPendingRecovery: true,
    }),
    "recover-pending-now",
  );
});

Deno.test("repeated same-temperature reconcile/inbox updates preserve armed retry pace and path to failed", async () => {
  const runSequence = async (withReconciles: boolean) => {
    const f = makeFixture();
    const pilot = { sidecarId: "server", sessionID: "pilot" };
    const msgs = [userMsg("m1", 1), userMsg("m2", 2)];
    let totalCatchupReads = 0;
    try {
      f.owner.setDemand({ sessions: [pilot], selected: pilot });
      await turns();
      await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 5 });

      f.owner.receive("server", {
        t: "content.head",
        sessionID: "pilot",
        clock: { epoch: "e1", seq: 10 },
        messageID: "m3",
      }, true);
      await turns();

      const tr = f.owner.get(pilot)!;
      const states: string[] = [];
      for (let step = 0; step < 5; step++) {
        assertEquals(f.requests.length, 1, `expected read at step ${step}`);
        totalCatchupReads++;
        await f.reply(f.requests.shift()!, msgs, { epoch: "e1", seq: 8 });
        states.push(tr.state.newerMessages.kind);
        if (withReconciles) {
          // Simulate ordinary inbox.snapshot / reconcile() reapplying "screen" between retries.
          for (let k = 0; k < 3; k++) {
            f.owner.receive("server", {
              t: "inbox.snapshot",
              generation: "g1",
              revision: k + 1,
              inbox: {
                projects: [],
                tasks: [],
                attention: [],
                seen: {},
                finishes: {},
                pathTemplates: [],
              },
            }, true);
            tr.temperature("screen");
            await turns();
          }
          assertEquals(
            f.requests.length,
            0,
            "same-temperature reconcile must not fire an immediate retry",
          );
        }
        if (step < 4) {
          f.timers.advance(20_000);
          await turns();
        }
      }
      return {
        totalCatchupReads,
        states,
        finalKind: tr.state.newerMessages.kind,
      };
    } finally {
      f.stop();
    }
  };

  const baseline = await runSequence(false);
  const withUpdates = await runSequence(true);
  assertEquals(baseline.finalKind, "failed");
  assertEquals(withUpdates, baseline);
});

Deno.test("resume timeout retires connection pending resume, ignores late answer, and admits background reads", async () => {
  const timers = fakeTimers();
  const sent: ClientFrame[] = [];
  const busy: boolean[] = [];
  let socket!: {
    readyState: number;
    onopen?(): void;
    onmessage?(event: { data: string }): void;
    onclose?(): void;
    send(data: string): void;
    close(): void;
  };
  const reqs = fixtureRequests();
  const longReqs = {
    ...reqs,
    policy: { ...reqs.policy, silencems: 180_000 },
  };
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame: (frame) => owner.receive("server", frame, true),
  }, {
    fetcher: bootstrapFetch({
      authenticated: true,
      setupRequired: false,
      authType: "none",
      principal: "fixture",
      requests: longReqs,
    }),
    environment: timers.environment,
    socket() {
      socket = {
        readyState: WebSocket.OPEN,
        send(data: string) {
          sent.push(JSON.parse(data));
        },
        close() {
          this.readyState = WebSocket.CLOSED;
        },
      };
      return socket as unknown as WebSocket;
    },
  });
  connection.onForeground((value) => busy.push(value));
  const owner = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
    clock: timers.clock,
    environment: timers.environment,
    idlePrefetchMs: 1500,
  });

  const a = { sidecarId: "server", sessionID: "a" };
  const b = { sidecarId: "server", sessionID: "b" };
  const scope = { sidecarId: "server", directory: "/proj" };
  const requestsFor = (id: string) =>
    sent.filter((f): f is Extract<ClientFrame, { t: "request" }> =>
      f.t === "request" && f.method === "session.messages" &&
      (f.params as { sessionID: string }).sessionID === id
    );
  const welcomeFrame = {
    t: "welcome",
    protocol: PROTOCOL_VERSION,
    transcriptResume: true,
    contentHead: true,
    messages: policy,
    requests: longReqs,
    sidecar: {
      version: "test",
      build: "test",
      instance: "inst-1",
      harness: { kind: "test", version: "1", url: "" },
    },
  };

  try {
    await connection.connect();
    socket.onopen!();
    socket.onmessage!({ data: JSON.stringify(welcomeFrame) });
    await turns();

    // Load baseline for selected a.
    owner.setDemand({ scope, sessions: [a], selected: a });
    await turns();
    const initA = requestsFor("a").at(-1)!;
    replyRequest(
      connection.rpc,
      initA,
      fixturePage("a", [userMsg("a1", 1, "a")], undefined, undefined, {
        epoch: "e1",
        seq: 5,
      }),
    );
    await turns();

    // Reconnect: a subscribes with `from` -> connection marks `a` resuming.
    await connection.connect();
    socket.onopen!();
    socket.onmessage!({ data: JSON.stringify(welcomeFrame) });
    await turns();
    assertEquals(connection.resumingTranscript("a"), true);

    // Queue a background read for b on the same server -> blocked while a is resuming.
    const reqsBeforeB = requestsFor("b").length;
    owner.setDemand({ scope, sessions: [a, b], selected: a });
    await turns();
    assertEquals(connection.foregroundBusy, true);
    assertEquals(
      requestsFor("b").length,
      reqsBeforeB,
      "background read for b is blocked while a awaits transcript.resume",
    );

    // Resume timeout fires -> retires connection's pending resume for a, runs resume-miss for a,
    // and once a's read settles, foreground clears and b's queued background read is admitted.
    timers.advance(TRANSCRIPT_READ_DEADLINE_MS);
    await turns();
    assertEquals(
      connection.resumingTranscript("a"),
      false,
      "timeout must retire connection pending resume for a",
    );

    const missA = requestsFor("a").at(-1)!;
    assert(missA !== initA, "timeout must trigger resume-miss read for a");
    replyRequest(
      connection.rpc,
      missA,
      fixturePage(
        "a",
        [userMsg("a1", 1, "a"), userMsg("a2", 2, "a")],
        undefined,
        undefined,
        { epoch: "e1", seq: 6 },
      ),
    );
    await turns();

    // Late transcript.resume for a arrives after timeout -> must be ignored.
    socket.onmessage!({
      data: JSON.stringify({
        t: "transcript.resume",
        sessionID: "a",
        delta: {
          from: {
            clock: { epoch: "e1", seq: 5 },
            version: { generation: 0, revision: 0 },
          },
          clock: { epoch: "e1", seq: 5 },
          events: [],
        },
      }),
    });
    await turns();
    assertEquals(owner.get(a)!.state.clock, { epoch: "e1", seq: 6 });

    // Background read for b on the same server must now be admitted and foreground cleared.
    assertEquals(connection.foregroundBusy, false);
    assert(
      requestsFor("b").length > reqsBeforeB,
      "background read for b must be admitted after a's resume timeout retired",
    );
  } finally {
    owner.stop();
    connection.stop();
  }
});

Deno.test("isPagingWaitingForNewest and isPagingRetired read only the operation object", () => {
  const first = { abort: new AbortController(), waitingForNewest: true };
  const second = { abort: new AbortController(), waitingForNewest: true };
  assertEquals(isPagingWaitingForNewest(undefined), false);
  assertEquals(isPagingWaitingForNewest(second), true);
  assertEquals(isPagingRetired(first), false);
  assertEquals(isPagingRetired(second), false);
  // Clearing or retiring the stale first operation never affects the second.
  first.waitingForNewest = false;
  first.abort.abort();
  assertEquals(isPagingRetired(first), true);
  assertEquals(isPagingRetired(second), false);
  assertEquals(isPagingWaitingForNewest(second), true);
  // Normal completion clears waitingForNewest without retiring the operation.
  second.waitingForNewest = false;
  assertEquals(isPagingWaitingForNewest(second), false);
  assertEquals(isPagingRetired(second), false);
});

Deno.test("stale paging waiter settling after reopen cannot cancel replacement waiter when a newer read starts", async () => {
  const storage = createMemoryCacheStorage();
  const cache = new LocalCache("http://example.test", {
    storage,
    principalStore: { getItem: () => "fixture", setItem() {} },
  });
  const page1 = Array.from(
    { length: 25 },
    (_, i) => userMsg(`m_${i + 10}`, i + 10),
  );
  const page0 = Array.from({ length: 10 }, (_, i) => userMsg(`m_${i}`, i));
  const latest = userMsg("m_60", 60);
  await cache.saveTranscript("pilot", page1, {
    info: {
      id: "pilot",
      directory: "/p",
      projectID: "p",
      title: "Pilot",
      archived: false,
      time: { created: 1, updated: 2 },
    },
  });
  await cache.loadTranscript("pilot");
  const f = makeFixture({ cache });
  const pilot = { sidecarId: "server", sessionID: "pilot" };
  try {
    f.owner.setDemand({ sessions: [pilot], selected: pilot });
    await turns();
    await f.reply(f.requests.shift()!, page1, { epoch: "e1", seq: 20 }, {
      items: page1,
      older: "cur-1",
    });

    const tr = f.owner.get(pilot)!;
    // Operation A waits on a held catch-up read.
    f.owner.receive("server", {
      t: "content.head",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: 21 },
      messageID: latest.id,
    }, true);
    await turns();
    assertEquals(f.requests.length, 1);
    f.requests.shift(); // hold catch-up A on the wire

    const waitA = tr.older();
    assertEquals(tr.state.paging, true);

    // Reopen the session synchronously so cached preview paints (loading=false)
    // and a new newest read (B1) starts while stale waiter A has not settled yet.
    tr.temperature("cold");
    tr.temperature("screen");
    assertEquals(tr.state.loading, false);

    // Replacement operation B waits on B1.
    const waitB = tr.bridge();
    assertEquals(tr.state.paging, true);

    // Let stale operation A settle and run its cleanup while B1 is still held.
    await waitA;
    await turns();
    assertEquals(tr.state.paging, true);

    // A newer read starts while B is still waiting; B must stay intact.
    void tr.refetch();
    await turns();
    assertEquals(
      tr.state.paging,
      true,
      "replacement waiter B must keep paging across a newer read start",
    );

    const newestReq = f.requests.at(-1)!;
    assertEquals(
      (newestReq.params as { before?: string }).before,
      undefined,
    );
    f.requests.length = 0;
    await f.reply(newestReq, [...page1, latest], { epoch: "e1", seq: 22 }, {
      items: [...page1, latest],
      older: "cur-1",
    });

    // Once the newer read settles, B's older-page request must run and load page0.
    const olderReq = f.requests.find((r) =>
      (r.params as { before?: string }).before === "cur-1"
    );
    assert(olderReq, "replacement waiter B must still send its older read");
    f.requests.splice(f.requests.indexOf(olderReq), 1);
    await f.reply(olderReq, page0, { epoch: "e1", seq: 22 }, {
      items: page0,
      older: null,
    });
    await waitB;
    assertEquals(tr.state.paging, false);
    assert(tr.state.messagesByID["m_0"], "B's older page must load");
  } finally {
    f.stop();
  }
});

Deno.test("streamed older page superseded after completion schedules head repair, even with a next older read running", async () => {
  for (const startNextOlder of [false, true]) {
    const f = makeFixture();
    const pilot = { sidecarId: "server", sessionID: "pilot" };
    const page2 = Array.from(
      { length: 25 },
      (_, i) => userMsg(`m_${i + 20}`, i + 20),
    );
    const page1 = Array.from(
      { length: 10 },
      (_, i) => userMsg(`m_${i + 10}`, i + 10),
    );
    try {
      f.owner.setDemand({ sessions: [pilot], selected: pilot });
      await turns();
      await f.reply(f.requests.shift()!, page2, { epoch: "e1", seq: 20 }, {
        items: page2,
        older: "cur-1",
      });

      const tr = f.owner.get(pilot)!;
      const older1 = tr.older();
      await turns();
      const req1 = f.requests.shift()!;
      assertEquals((req1.params as { before?: string }).before, "cur-1");

      const load = {
        id: req1.ref.key,
        scope: { kind: "session-messages", sessionID: "pilot" },
        boundary: { kind: "page", before: "cur-1", limit: 10 },
        generation: "source",
        revision: 1,
        state: "loading",
      } as const;
      const streamedPage = {
        ...fixturePage("pilot", page1, undefined, undefined, {
          epoch: "e1",
          seq: 20,
        }),
        items: page1,
        older: "cur-2",
        load,
      };
      // Streamed older page paints early -> op1 finishes normally (not retired).
      f.owner.receive("server", {
        t: "load.chunk",
        request: req1.ref,
        epoch: 0,
        load,
        data: { kind: "message-page", page: streamedPage },
      }, true);
      await older1;
      await turns();
      assertEquals(tr.state.paging, false);
      assert(tr.state.messagesByID["m_10"], "streamed older page painted");

      if (startNextOlder) {
        // Start a second older-page load while req1 is still waiting for coverage.
        void tr.older();
        await turns();
        assertEquals(tr.state.paging, true);
      }

      // Final RPC outcome for req1 returns superseded with an advanced witness.
      replyRequest(f.connection.rpc, req1, {
        kind: "superseded",
        owner: { sessionID: "pilot" },
        version: { generation: 1, revision: 0 },
        clock: { epoch: "e1", seq: 21 },
      });
      await turns();

      const headRepair = f.requests.find((r) =>
        (r.params as { before?: string }).before === undefined
      );
      assert(
        headRepair,
        `expected head repair after streamed older page superseded (startNextOlder=${startNextOlder})`,
      );
    } finally {
      f.stop();
    }
  }
});

Deno.test("retired streamed older page ignores late superseded and late failure without scheduling repair or page error", async () => {
  for (const outcome of ["superseded", "failure"] as const) {
    const f = makeFixture();
    const pilot = { sidecarId: "server", sessionID: "pilot" };
    const page2 = Array.from(
      { length: 25 },
      (_, i) => userMsg(`m_${i + 20}`, i + 20),
    );
    try {
      f.owner.setDemand({ sessions: [pilot], selected: pilot });
      await turns();
      await f.reply(f.requests.shift()!, page2, { epoch: "e1", seq: 20 }, {
        items: page2,
        older: "cur-1",
      });

      const tr = f.owner.get(pilot)!;
      // Start an older read, paint streamed chunk with already-known items so
      // `again` stays true and op stays active (not finished) when retired.
      const older1 = tr.older();
      await turns();
      const req1 = f.requests.shift()!;
      assertEquals((req1.params as { before?: string }).before, "cur-1");

      const load = {
        id: req1.ref.key,
        scope: { kind: "session-messages", sessionID: "pilot" },
        boundary: { kind: "page", before: "cur-1", limit: 10 },
        generation: "source",
        revision: 1,
        state: "loading",
      } as const;
      const streamedPage = {
        ...fixturePage("pilot", page2, undefined, undefined, {
          epoch: "e1",
          seq: 20,
        }),
        items: page2,
        older: "cur-2",
        load,
      };
      f.owner.receive("server", {
        t: "load.chunk",
        request: req1.ref,
        epoch: 0,
        load,
        data: { kind: "message-page", page: streamedPage },
      }, true);
      await turns();

      // Retire op1 via a newest read (refetch -> retirePaging() aborts op1).
      void tr.refetch();
      await turns();
      await older1;
      // Complete the refetch cleanly so no error or repair is pending.
      const refetchReq = f.requests.shift()!;
      assertEquals(
        (refetchReq.params as { before?: string }).before,
        undefined,
      );
      await f.reply(refetchReq, page2, { epoch: "e1", seq: 20 }, {
        items: page2,
        older: "cur-1",
      });
      assertEquals(f.requests.length, 0);
      assertEquals(tr.state.pageError, undefined);

      // Deliver late superseded or late failure for the retired req1.
      if (outcome === "superseded") {
        replyRequest(f.connection.rpc, req1, {
          kind: "superseded",
          owner: { sessionID: "pilot" },
          version: { generation: 1, revision: 0 },
          clock: { epoch: "e1", seq: 25 },
        });
      } else {
        replyRequest(f.connection.rpc, req1, undefined, {
          code: "fixture.late-boom",
          retry: "new-intent",
          diagnosticID: "diag-late-retired",
        });
      }
      await turns();

      assertEquals(
        f.requests.length,
        0,
        `retired older op (${outcome}) must not schedule head repair`,
      );
      assertEquals(
        tr.state.pageError,
        undefined,
        `retired older op (${outcome}) must not report a page error`,
      );
    } finally {
      f.stop();
    }
  }
});
