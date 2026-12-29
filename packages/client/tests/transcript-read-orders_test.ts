// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type ClientFrame,
  type Message,
  type MessagePolicy,
  PROTOCOL_VERSION,
  type TranscriptPosition,
  type UserMessage,
} from "@otk/protocol";
import { SidecarConnection } from "../connection.ts";
import { failureValue } from "../failure-features.ts";
import {
  createTranscript,
  nextOlderPageFailureError,
  shouldDeferPagingForNewest,
  shouldResetReadRetry,
  type TranscriptState,
} from "../transcript.ts";
import type { TranscriptClock } from "../transcripts.ts";
import {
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
    advanceNext(): boolean {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === undefined) return false;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      if (entry.at > now) now = entry.at;
      entry.run();
      return true;
    },
  };
}

const turns = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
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

function userMsg(id: string, created: number): UserMessage {
  return {
    id,
    sessionID: "pilot",
    role: "user",
    sourceOrder: created,
    time: { created },
    parts: [{
      id: `${id}:text:0`,
      kind: "text",
      synthetic: false,
      blocks: [{
        b: "paragraph",
        inline: [{ i: "text", text: `msg ${id}` }],
      }],
    }],
  };
}

const BASE_PAGE: UserMessage[] = Array.from(
  { length: 25 },
  (_, i) => userMsg(`m_${i + 20}`, i + 20),
);
const OLDER_PAGE_1: UserMessage[] = Array.from(
  { length: 10 },
  (_, i) => userMsg(`m_${i + 10}`, i + 10),
);
const OLDER_PAGE_2: UserMessage[] = Array.from(
  { length: 10 },
  (_, i) => userMsg(`m_${i}`, i),
);

type EventKind =
  | "head-newer"
  | "head-clockless"
  | "live-content"
  | "newest-ok"
  | "newest-fail-transient"
  | "newest-fail-fatal"
  | "newest-superseded"
  | "older-request"
  | "older-paint"
  | "older-ok"
  | "older-fail-transient"
  | "older-fail-fatal"
  | "older-superseded"
  | "timer"
  | "reconnect-resume"
  | "reconnect-no-resume"
  | "leave-screen"
  | "return-screen";

const ALL_EVENTS: readonly EventKind[] = [
  "head-newer",
  "head-clockless",
  "live-content",
  "newest-ok",
  "newest-fail-transient",
  "newest-fail-fatal",
  "newest-superseded",
  "older-request",
  "older-paint",
  "older-ok",
  "older-fail-transient",
  "older-fail-fatal",
  "older-superseded",
  "timer",
  "reconnect-resume",
  "reconnect-no-resume",
  "leave-screen",
  "return-screen",
];

type PendingRead = {
  frame: Extract<ClientFrame, { t: "request" }>;
  before: string | undefined;
  signal: AbortSignal | undefined;
  streamed: boolean;
  replaced: boolean;
};

type RequestedOlder = {
  cursor: string;
  cancelled: boolean;
};

interface Harness {
  readonly state: TranscriptState;
  availableEvents(): EventKind[];
  apply(event: EventKind): Promise<void>;
  checkStep(seq: readonly EventKind[]): string | undefined;
  drainAndCheck(seq: readonly EventKind[]): Promise<string | undefined>;
  stop(): void;
}

async function createHarness(): Promise<Harness> {
  const timers = fakeTimers();
  const pendingReads: PendingRead[] = [];
  let totalReadsSent = 0;
  const signalByKey = new Map<string, AbortSignal | undefined>();
  const resuming = new Set<string>();
  let subscribePosition: (() => TranscriptPosition | undefined) | undefined;
  let serverSeq = 20;
  let serverGen = 0;
  let clocklessSerial = 0;
  const serverMessages: UserMessage[] = [...BASE_PAGE];
  let onScreen = true;
  let allowFatalPageError = false;
  let sawFatalOlder = false;
  const requestedOlder: RequestedOlder[] = [];

  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: policy });
  Object.defineProperty(connection, "connected", {
    configurable: true,
    get: () => true,
  });
  Object.defineProperty(connection, "transcriptReadOutcomes", {
    configurable: true,
    get: () => true,
  });
  connectRequests(connection.rpc);

  const origCall = connection.rpc.call.bind(connection.rpc);
  connection.rpc.call = ((
    method: string,
    params: unknown,
    options?: { intent?: { key: string }; signal?: AbortSignal },
  ) => {
    if (method === "session.messages" && options?.intent?.key) {
      signalByKey.set(options.intent.key, options.signal);
    }
    return origCall(method as never, params as never, options as never);
  }) as typeof connection.rpc.call;

  connection.send = (frame) => {
    if (frame.t === "request" && frame.method === "session.messages") {
      totalReadsSent++;
      const before = (frame.params as { before?: string }).before;
      // Earlier un-answered reads on the same boundary are now displaced.
      for (const existing of pendingReads) {
        if (!existing.streamed) existing.replaced = true;
      }
      pendingReads.push({
        frame,
        before,
        signal: signalByKey.get(frame.ref.key),
        streamed: false,
        replaced: false,
      });
    }
  };
  connection.subscribe = (_sessionID, enabled, position) => {
    subscribePosition = enabled ? position : undefined;
    if (!enabled) resuming.delete("pilot");
  };
  connection.resumingTranscript = (id) => resuming.has(id);
  connection.retireTranscriptResume = (id) => resuming.delete(id);

  const pilot = { sidecarId: "server", sessionID: "pilot" };
  const tr = createTranscript(
    pilot,
    () => connection,
    () => undefined,
    (run) => run(),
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

  const openNewest = () => pendingReads.filter((r) => r.before === undefined);
  const openOlder = () => pendingReads.filter((r) => r.before !== undefined);
  const removeRead = (target: PendingRead) => {
    const idx = pendingReads.indexOf(target);
    if (idx >= 0) pendingReads.splice(idx, 1);
  };
  const nextOlderCursor = (): string | undefined => {
    if (!tr.state.messagesByID["m_10"]) return "cur-1";
    if (!tr.state.messagesByID["m_0"]) return "cur-2";
    return undefined;
  };
  const markPendingOlderCancelled = () => {
    for (const req of requestedOlder) {
      if (
        (req.cursor === "cur-1" && !tr.state.messagesByID["m_10"]) ||
        (req.cursor === "cur-2" && !tr.state.messagesByID["m_0"])
      ) {
        req.cancelled = true;
      }
    }
  };

  const makePage = (
    items: Message[],
    older: string | null,
    seq = serverSeq,
    gen = serverGen,
  ) => ({
    ...fixturePage("pilot", items, undefined, undefined, {
      epoch: "e1",
      seq,
    }),
    items,
    older,
    version: { generation: gen, revision: 0 },
  });

  const replyNewestOk = async (item: PendingRead) => {
    removeRead(item);
    replyRequest(
      connection.rpc,
      item.frame,
      makePage(serverMessages, "cur-1"),
    );
    await turns();
  };

  const replyOlderOk = async (item: PendingRead) => {
    removeRead(item);
    const items = item.before === "cur-1" ? OLDER_PAGE_1 : OLDER_PAGE_2;
    const older = item.before === "cur-1" ? "cur-2" : null;
    const base = makePage(items, older);
    replyRequest(
      connection.rpc,
      item.frame,
      item.streamed
        ? {
          ...base,
          load: {
            id: item.frame.ref.key,
            scope: { kind: "session-messages", sessionID: "pilot" },
            boundary: { kind: "page", before: item.before, limit: 10 },
            generation: "source",
            revision: 2,
            state: "complete" as const,
          },
        }
        : base,
    );
    await turns();
  };

  // Start painted, up to date, on screen, with older pages available.
  tr.temperature("screen");
  await turns();
  await replyNewestOk(openNewest()[0]!);

  const welcomeFrame = {
    t: "welcome" as const,
    protocol: PROTOCOL_VERSION,
    transcriptResume: true as const,
    contentHead: true as const,
    messages: policy,
    requests: fixtureRequests(),
    sidecar: {
      version: "test",
      build: "test",
      instance: "inst-1",
      harness: { kind: "test", version: "1", url: "" },
    },
  };

  const apply = async (event: EventKind) => {
    switch (event) {
      case "head-newer": {
        serverSeq++;
        const msg = userMsg(`m_head_${serverSeq}`, 100 + serverSeq);
        serverMessages.push(msg);
        tr.receive("server", {
          t: "content.head",
          sessionID: "pilot",
          clock: { epoch: "e1", seq: serverSeq },
          messageID: msg.id,
        });
        await turns();
        return;
      }
      case "head-clockless": {
        clocklessSerial++;
        tr.receive("server", {
          t: "content.head",
          sessionID: "pilot",
          messageID: `m_cl_${clocklessSerial}`,
        });
        await turns();
        return;
      }
      case "live-content": {
        serverSeq++;
        if (tr.state.clock && serverSeq > tr.state.clock.seq + 1) {
          // A live clock gap triggers invalidation.
          markPendingOlderCancelled();
        }
        const msg = userMsg(`m_live_${serverSeq}`, 100 + serverSeq);
        serverMessages.push(msg);
        tr.receive("server", {
          t: "content",
          sessionID: "pilot",
          clock: { epoch: "e1", seq: serverSeq },
          event: { op: "message.upsert", message: msg },
        });
        await turns();
        return;
      }
      case "newest-ok": {
        const item = openNewest()[0];
        if (!item) return;
        await replyNewestOk(item);
        return;
      }
      case "newest-fail-transient": {
        const item = openNewest()[0];
        if (!item) return;
        removeRead(item);
        replyRequest(connection.rpc, item.frame, undefined, {
          code: "transport.offline",
          retry: "same-intent",
          diagnosticID: "diag-newest-transient",
        });
        await turns();
        return;
      }
      case "newest-fail-fatal": {
        const item = openNewest()[0];
        if (!item) return;
        removeRead(item);
        if (!item.signal?.aborted && !item.replaced) {
          allowFatalPageError = true;
        }
        replyRequest(connection.rpc, item.frame, undefined, {
          code: "fixture.boom",
          retry: "new-intent",
          diagnosticID: "diag-newest-fatal",
        });
        await turns();
        return;
      }
      case "newest-superseded": {
        const item = openNewest()[0];
        if (!item) return;
        removeRead(item);
        serverGen++;
        markPendingOlderCancelled();
        replyRequest(connection.rpc, item.frame, {
          kind: "superseded",
          owner: { sessionID: "pilot" },
          version: { generation: serverGen, revision: 0 },
          clock: { epoch: "e1", seq: serverSeq },
        });
        await turns();
        return;
      }
      case "older-request": {
        const cursor = nextOlderCursor();
        if (!cursor) return;
        requestedOlder.push({ cursor, cancelled: false });
        void tr.older();
        await turns();
        return;
      }
      case "older-paint": {
        const item = openOlder().find((r) => !r.streamed);
        if (!item) return;
        item.streamed = true;
        const items = item.before === "cur-1" ? OLDER_PAGE_1 : OLDER_PAGE_2;
        const older = item.before === "cur-1" ? "cur-2" : null;
        const load = {
          id: item.frame.ref.key,
          scope: { kind: "session-messages" as const, sessionID: "pilot" },
          boundary: {
            kind: "page" as const,
            before: item.before,
            limit: 10,
          },
          generation: "source" as const,
          revision: 1,
          state: "loading" as const,
        };
        tr.receive("server", {
          t: "load.chunk",
          request: item.frame.ref,
          epoch: 0,
          load,
          data: {
            kind: "message-page",
            page: makePage(items, older),
          },
        });
        await turns();
        return;
      }
      case "older-ok": {
        const item = openOlder()[0];
        if (!item) return;
        await replyOlderOk(item);
        return;
      }
      case "older-fail-transient": {
        const item = openOlder()[0];
        if (!item) return;
        removeRead(item);
        replyRequest(connection.rpc, item.frame, undefined, {
          code: "transport.offline",
          retry: "same-intent",
          diagnosticID: "diag-older-transient",
        });
        await turns();
        return;
      }
      case "older-fail-fatal": {
        const item = openOlder()[0];
        if (!item) return;
        removeRead(item);
        if (!item.signal?.aborted && !item.replaced) {
          allowFatalPageError = true;
          sawFatalOlder = true;
        }
        replyRequest(connection.rpc, item.frame, undefined, {
          code: "fixture.older-boom",
          retry: "new-intent",
          diagnosticID: "diag-older-fatal",
        });
        await turns();
        return;
      }
      case "older-superseded": {
        const item = openOlder()[0];
        if (!item) return;
        removeRead(item);
        serverGen++;
        markPendingOlderCancelled();
        replyRequest(connection.rpc, item.frame, {
          kind: "superseded",
          owner: { sessionID: "pilot" },
          version: { generation: serverGen, revision: 0 },
          clock: { epoch: "e1", seq: serverSeq },
        });
        await turns();
        return;
      }
      case "timer": {
        timers.advanceNext();
        await turns();
        return;
      }
      case "reconnect-resume":
      case "reconnect-no-resume": {
        markPendingOlderCancelled();
        const from = subscribePosition?.();
        if (from) resuming.add("pilot");
        tr.receive("server", welcomeFrame);
        await turns();
        if (event === "reconnect-resume" && from && resuming.delete("pilot")) {
          const missed = serverMessages.filter((m) =>
            !tr.state.messagesByID[m.id]
          );
          const events = missed.map((message, idx) => ({
            clock: {
              epoch: "e1",
              seq: from.clock.seq + idx + 1,
            },
            event: { op: "message.upsert" as const, message },
          }));
          const endSeq = events.at(-1)?.clock.seq ?? from.clock.seq;
          if (
            from.version.generation === serverGen &&
            endSeq === serverSeq
          ) {
            tr.receive("server", {
              t: "transcript.resume",
              sessionID: "pilot",
              delta: {
                from,
                clock: { epoch: "e1", seq: serverSeq },
                events,
              },
            });
          } else {
            tr.receive("server", {
              t: "transcript.resume",
              sessionID: "pilot",
            });
          }
          await turns();
        }
        return;
      }
      case "leave-screen": {
        markPendingOlderCancelled();
        onScreen = false;
        tr.temperature("warm");
        await turns();
        return;
      }
      case "return-screen": {
        onScreen = true;
        tr.temperature("screen");
        await turns();
        return;
      }
    }
  };

  const checkStep = (seq: readonly EventKind[]): string | undefined => {
    const st = tr.state;
    if (!allowFatalPageError && st.pageError !== undefined) {
      return `spurious pageError after [${seq.join(" -> ")}]: ${
        JSON.stringify(st.pageError)
      }`;
    }
    if (onScreen && (st.behind || st.continuity === "missing")) {
      const liveNewest = openNewest().some((r) => !r.signal?.aborted);
      const liveStreamedOlder = openOlder().some((r) =>
        r.streamed && !r.signal?.aborted
      );
      const running = liveNewest || st.loading ||
        st.newerMessages.kind === "loading";
      const scheduled = timers.pendingCount() > 0;
      const waitingWithWaker = st.newerMessages.kind === "waiting" && (
        (st.newerMessages.reason === "resume" && resuming.has("pilot") &&
          timers.pendingCount() > 0) ||
        (st.newerMessages.reason === "retry" && timers.pendingCount() > 0) ||
        (st.newerMessages.reason === "lane" &&
          (liveNewest || liveStreamedOlder))
      );
      const errorWithRetry = st.newerMessages.kind === "failed" ||
        st.pageError !== undefined;
      if (!running && !scheduled && !waitingWithWaker && !errorWithRetry) {
        return `stuck behind/missing on screen after [${
          seq.join(" -> ")
        }] (behind=${st.behind}, continuity=${st.continuity}, newer=${st.newerMessages.kind}, openNewest=${openNewest().length}, timers=${timers.pendingCount()}, resuming=${
          resuming.has("pilot")
        })`;
      }
    }
    return undefined;
  };

  const drainAndCheck = async (
    seq: readonly EventKind[],
  ): Promise<string | undefined> => {
    if (!onScreen) {
      onScreen = true;
      tr.temperature("screen");
      await turns();
    }

    const drainLoop = async () => {
      for (let round = 0; round < 30; round++) {
        let progressed = false;
        while (openNewest().length > 0) {
          await replyNewestOk(openNewest()[0]!);
          progressed = true;
        }
        while (openOlder().length > 0) {
          await replyOlderOk(openOlder()[0]!);
          progressed = true;
        }
        if (timers.pendingCount() > 0) {
          timers.advanceNext();
          await turns();
          progressed = true;
        }
        if (!progressed) break;
      }
    };

    await drainLoop();

    // Check uncancelled older requests BEFORE retrying any deliberate fatal failure:
    // each must have loaded or show an actionable error with Retry on screen.
    for (const req of requestedOlder) {
      if (req.cancelled) continue;
      const loaded = req.cursor === "cur-1"
        ? !!tr.state.messagesByID["m_10"]
        : !!tr.state.messagesByID["m_0"];
      const showsOwnFailure = sawFatalOlder &&
        tr.state.pageError !== undefined &&
        tr.state.retryOlderPage !== undefined;
      const blockedByNewestError = tr.state.pageError !== undefined &&
        tr.state.retryOlderPage === undefined;
      if (!loaded && !showsOwnFailure && !blockedByNewestError) {
        return `requested older page ${req.cursor} neither loaded nor showed its own failure after [${
          seq.join(" -> ")
        }] (paging=${tr.state.paging}, pageError=${
          Boolean(tr.state.pageError)
        }, behind=${tr.state.behind}, continuity=${tr.state.continuity})`;
      }
    }

    // Drive every visible Retry button the same way the UI does, asserting that
    // clicking Retry on screen always starts a read.
    for (let retryRound = 0; retryRound < 3; retryRound++) {
      if (tr.state.pageError !== undefined) {
        const before = totalReadsSent;
        if (tr.state.retryOlderPage) void tr.state.retryOlderPage();
        else void tr.refetch();
        await turns();
        if (totalReadsSent === before) {
          return `Retry on pageError started no read after [${
            seq.join(" -> ")
          }] (retryOlderPage=${
            Boolean(tr.state.retryOlderPage)
          }, continuity=${tr.state.continuity}, behind=${tr.state.behind})`;
        }
        await drainLoop();
        continue;
      }
      if (tr.state.newerMessages.kind === "failed") {
        const before = totalReadsSent;
        tr.state.newerMessages.retry();
        await turns();
        if (totalReadsSent === before) {
          return `Retry on newerMessages.failed started no read after [${
            seq.join(" -> ")
          }]`;
        }
        await drainLoop();
        continue;
      }
      break;
    }

    const st = tr.state;
    if (st.pageError !== undefined) {
      return `pageError remained after Retry at end of [${seq.join(" -> ")}]`;
    }
    if (st.error !== undefined) {
      return `error remained after Retry at end of [${seq.join(" -> ")}]`;
    }
    if (st.retryOlderPage !== undefined) {
      return `retryOlderPage remained after Retry at end of [${
        seq.join(" -> ")
      }]`;
    }
    for (const req of requestedOlder) {
      if (req.cancelled) continue;
      const loaded = req.cursor === "cur-1"
        ? !!st.messagesByID["m_10"]
        : !!st.messagesByID["m_0"];
      if (!loaded) {
        return `requested older page ${req.cursor} still not loaded after Retry at end of [${
          seq.join(" -> ")
        }]`;
      }
    }
    if (st.behind) {
      return `still behind at end of [${
        seq.join(" -> ")
      }] (clock=${st.clock?.seq}, serverSeq=${serverSeq}, newer=${st.newerMessages.kind})`;
    }
    if (st.continuity !== "ready") {
      return `continuity=${st.continuity} (expected ready) at end of [${
        seq.join(" -> ")
      }]`;
    }
    if (st.clock?.seq !== serverSeq) {
      return `clock=${st.clock?.seq} != serverSeq=${serverSeq} at end of [${
        seq.join(" -> ")
      }]`;
    }
    if (st.loading || st.newerMessages.kind !== "idle") {
      return `loading line left on at end of [${
        seq.join(" -> ")
      }] (loading=${st.loading}, newer=${st.newerMessages.kind})`;
    }
    if (st.paging) {
      return `paging left on at end of [${seq.join(" -> ")}]`;
    }

    // Probe: live content must be accepted again.
    serverSeq++;
    const probe = userMsg(`m_probe_${serverSeq}`, 500 + serverSeq);
    serverMessages.push(probe);
    tr.receive("server", {
      t: "content",
      sessionID: "pilot",
      clock: { epoch: "e1", seq: serverSeq },
      event: { op: "message.upsert", message: probe },
    });
    await turns();
    if (!tr.state.messagesByID[probe.id] || tr.state.clock?.seq !== serverSeq) {
      return `live content rejected at end of [${
        seq.join(" -> ")
      }] (clock=${tr.state.clock?.seq}, expected=${serverSeq})`;
    }
    return undefined;
  };

  return {
    get state() {
      return tr.state;
    },
    availableEvents() {
      const out: EventKind[] = [];
      const hasNewest = openNewest().length > 0;
      const hasOlder = openOlder().length > 0;
      const hasUnstreamedOlder = openOlder().some((r) => !r.streamed);
      const canOlder = onScreen && !tr.state.paging && !tr.state.loading &&
        nextOlderCursor() !== undefined;
      for (const e of ALL_EVENTS) {
        if (
          (e === "newest-ok" || e === "newest-fail-transient" ||
            e === "newest-fail-fatal" || e === "newest-superseded") &&
          !hasNewest
        ) continue;
        if (e === "older-paint" && !hasUnstreamedOlder) continue;
        if (
          (e === "older-ok" || e === "older-fail-transient" ||
            e === "older-fail-fatal" || e === "older-superseded") &&
          !hasOlder
        ) continue;
        if (e === "older-request" && !canOlder) continue;
        if (e === "timer" && timers.pendingCount() === 0) continue;
        if (e === "leave-screen" && !onScreen) continue;
        if (e === "return-screen" && onScreen) continue;
        out.push(e);
      }
      return out;
    },
    apply,
    checkStep,
    drainAndCheck,
    stop() {
      tr.stop();
      connection.rpc.close();
    },
  };
}

Deno.test("all overlapping read/event orders up to length 4 keep continuity, paging, and recovery whole", async () => {
  const MAX_LEN = 4;
  const started = performance.now();
  let tested = 0;
  let firstFailure: string | undefined;

  // BFS by length (1..MAX_LEN) so the first failure found is the shortest sequence.
  let frontier: EventKind[][] = [[]];
  for (let len = 1; len <= MAX_LEN && !firstFailure; len++) {
    const nextFrontier: EventKind[][] = [];
    for (const prefix of frontier) {
      // Determine which events are enabled after `prefix`.
      const probe = await createHarness();
      let choices: EventKind[];
      try {
        for (const step of prefix) await probe.apply(step);
        choices = probe.availableEvents();
      } finally {
        probe.stop();
      }
      for (const event of choices) {
        const seq = [...prefix, event];
        tested++;
        const h = await createHarness();
        try {
          for (let i = 0; i < seq.length; i++) {
            await h.apply(seq[i]);
            const stepErr = h.checkStep(seq.slice(0, i + 1));
            if (stepErr) {
              firstFailure = stepErr;
              break;
            }
          }
          if (!firstFailure) {
            const endErr = await h.drainAndCheck(seq);
            if (endErr) firstFailure = endErr;
          }
        } finally {
          h.stop();
        }
        if (firstFailure) break;
        if (len < MAX_LEN) nextFrontier.push(seq);
      }
      if (firstFailure) break;
    }
    frontier = nextFrontier;
  }

  const elapsedMs = Math.round(performance.now() - started);
  console.log(
    `all-orders tested=${tested} elapsedMs=${elapsedMs} maxLen=${MAX_LEN}`,
  );
  assert(!firstFailure, firstFailure ?? "unexpected failure");
});

Deno.test("shared read recovery rules preserve retries, catch-up deferral, and continuity errors", () => {
  assertEquals(shouldResetReadRetry({ missing: false, behind: false }), true);
  assertEquals(shouldResetReadRetry({ missing: true, behind: false }), false);
  assertEquals(shouldResetReadRetry({ missing: false, behind: true }), false);
  assertEquals(shouldResetReadRetry({ missing: true, behind: true }), false);

  assertEquals(shouldDeferPagingForNewest("catchup"), true);
  assertEquals(shouldDeferPagingForNewest("prefetch"), true);
  assertEquals(shouldDeferPagingForNewest("recovery"), true);
  assertEquals(shouldDeferPagingForNewest("resume-miss"), true);
  assertEquals(shouldDeferPagingForNewest("retry"), false);
  assertEquals(shouldDeferPagingForNewest("open"), false);
  assertEquals(shouldDeferPagingForNewest("invalidated"), false);
  assertEquals(shouldDeferPagingForNewest("resync"), false);

  const newestBoom = failureValue(new Error("newest boom"));
  const olderBoom = failureValue(new Error("older boom"));
  const retryFn = () => Promise.resolve();
  assertEquals(
    nextOlderPageFailureError({
      recover: true,
      missing: true,
      existingError: newestBoom,
      existingPageError: newestBoom,
      olderFailure: olderBoom,
      retryPage: retryFn,
    }),
    {
      error: newestBoom,
      pageError: newestBoom,
      retryOlderPage: undefined,
      deferOlderRetry: true,
    },
  );
  assertEquals(
    nextOlderPageFailureError({
      recover: false,
      missing: true,
      existingError: newestBoom,
      existingPageError: newestBoom,
      olderFailure: olderBoom,
      retryPage: retryFn,
    }),
    {
      error: newestBoom,
      pageError: newestBoom,
      retryOlderPage: undefined,
      deferOlderRetry: true,
    },
  );
  assertEquals(
    nextOlderPageFailureError({
      recover: true,
      missing: false,
      existingError: undefined,
      existingPageError: undefined,
      olderFailure: olderBoom,
      retryPage: retryFn,
    }),
    {
      error: undefined,
      pageError: undefined,
      retryOlderPage: retryFn,
      deferOlderRetry: true,
    },
  );
  assertEquals(
    nextOlderPageFailureError({
      recover: false,
      missing: false,
      existingError: undefined,
      existingPageError: undefined,
      olderFailure: olderBoom,
      retryPage: retryFn,
    }),
    {
      error: olderBoom,
      pageError: olderBoom,
      retryOlderPage: retryFn,
      deferOlderRetry: false,
    },
  );
});

Deno.test("fatal newest catch-up failure after fatal older-page failure owns Retry and loads older page after recovery", async () => {
  const h = await createHarness();
  try {
    await h.apply("older-request");
    await h.apply("older-fail-fatal");
    assert(h.state.pageError !== undefined, "older failure shown");
    assert(h.state.retryOlderPage !== undefined, "older Retry attached");

    await h.apply("head-newer");
    await h.apply("newest-fail-fatal");
    assert(h.state.pageError !== undefined, "newest failure shown");
    assertEquals(
      h.state.retryOlderPage,
      undefined,
      "fatal newest failure must clear retryOlderPage so Retry starts a newest read",
    );

    const endErr = await h.drainAndCheck([
      "older-request",
      "older-fail-fatal",
      "head-newer",
      "newest-fail-fatal",
    ]);
    assert(!endErr, endErr ?? "Retry must recover both newest and older pages");
    assert(
      h.state.messagesByID["m_10"],
      "older page loaded after newest Retry",
    );
  } finally {
    h.stop();
  }
});

Deno.test("replacement older page succeeding after streamed older page fails transiently keeps continuity recovery scheduled", async () => {
  const h = await createHarness();
  try {
    // 1. Older read A starts and paints streamed bodies, finishing its paging op.
    await h.apply("older-request");
    await h.apply("older-paint");
    assertEquals(h.state.paging, false);
    assert(h.state.messagesByID["m_10"], "older page A painted");

    // 2. Older read B starts and waits for A's final coverage.
    await h.apply("older-request");
    assertEquals(h.state.paging, true);

    // 3. A returns a transient failure -> marks continuity missing and schedules recovery.
    await h.apply("older-fail-transient");
    assertEquals(h.state.continuity, "missing");

    // 4. B succeeds -> must NOT cancel the continuity recovery timer while missing.
    await h.apply("older-ok");
    assert(h.state.messagesByID["m_0"], "older page B loaded");
    assertEquals(h.state.continuity, "missing");
    const stepErr = h.checkStep([
      "older-request",
      "older-paint",
      "older-request",
      "older-fail-transient",
      "older-ok",
    ]);
    assert(!stepErr, stepErr ?? "recovery must stay scheduled");

    // 5. Recovery timer fires and restores full continuity and live acceptance.
    const endErr = await h.drainAndCheck([
      "older-request",
      "older-paint",
      "older-request",
      "older-fail-transient",
      "older-ok",
    ]);
    assert(!endErr, endErr ?? "recovery must settle cleanly");
  } finally {
    h.stop();
  }
});
