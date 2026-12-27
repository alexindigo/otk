// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import {
  type AssistantMessage,
  type ClientFrame,
  type ContentClock,
  type ContentOp,
  type ContentSession,
  type Message,
  type MessagePage,
  PROTOCOL_VERSION,
  type ServerFrame,
  type TranscriptDelta,
  type TranscriptPosition,
  type UserMessage,
} from "@otk/protocol";
import { SidecarConnection } from "../connection.ts";
import { createMemoryCacheStorage, LocalCache } from "../local-cache.ts";
import type { OperationReportPort } from "../failure-features.ts";
import { createSession } from "../session.ts";
import { createState } from "../state.ts";
import { createTranscripts } from "../transcripts.ts";
import { shellEntry } from "./shell-fixture.ts";
import {
  bootstrapFetch,
  fixtureFailure,
  fixtureRequestPolicy,
  fixtureRequests,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";

const SESSION = "s1";
const target = { sidecarId: "server", sessionID: SESSION };
const demand = {
  scope: { sidecarId: "server", directory: "/p" },
  sessions: [target],
  selected: target,
};
const session: ContentSession = {
  id: SESSION,
  directory: "/p",
  projectID: "p",
  title: "Saved title",
  archived: false,
  time: { created: 1, updated: 1 },
  selection: { agent: "build" },
};
const user = (id: string, created: number, text = id): UserMessage => ({
  id,
  sessionID: SESSION,
  role: "user",
  time: { created },
  parts: [{
    id: `${id}-p`,
    kind: "text",
    synthetic: false,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text }] }],
  }],
});
const rows = Array.from({ length: 4 }, (_, i) => user(`m${i + 1}`, i + 1));
const digest = (message: Message) => `d:${JSON.stringify(message).length}`;
const withDigests = (page: MessagePage, sent = page.items): MessagePage => ({
  ...page,
  items: sent,
  bodies: page.items.map((item) => [item.id, digest(item)]),
});
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
type Request = Extract<ClientFrame, { t: "request" }>;

/** The browser storage that survives between page loads. */
function browser() {
  const storage = createMemoryCacheStorage();
  const pages: { stop(): void }[] = [];
  return {
    storage,
    /** One page load: real cache, connection and transcripts, fake socket. */
    page(
      options: {
        resumes?: boolean;
        digests?: boolean;
        reportOperation?: OperationReportPort;
      } = {},
    ) {
      const sent: ClientFrame[] = [];
      const busy: boolean[] = [];
      let socket!: {
        onopen?(): void;
        onmessage?(event: { data: string }): void;
        readyState: number;
        close(): void;
        send(data: string): void;
      };
      const cache = new LocalCache("http://example.test", {
        storage,
        principalStore: { getItem: () => "fixture", setItem() {} },
      });
      const connection = new SidecarConnection("http://example.test", {
        status() {},
        frame: (frame) => receive(frame),
      }, {
        policy: fixtureRequestPolicy,
        fetcher: bootstrapFetch(),
        socket() {
          socket = {
            readyState: WebSocket.OPEN,
            close() {},
            send: (data) => sent.push(JSON.parse(data)),
          };
          return socket as unknown as WebSocket;
        },
      });
      connection.onForeground((value) => busy.push(value));
      const owner = createTranscripts({
        connection: () => connection,
        entry: () => undefined,
        localCache: () => cache,
        reportOperation: options.reportOperation,
      });
      let receive = (frame: ServerFrame): void =>
        owner.receive("server", frame, true);
      const deliver = (frame: unknown) =>
        socket.onmessage!({ data: JSON.stringify(frame) });
      const page = {
        cache,
        connection,
        owner,
        busy,
        deliver,
        /** A selected session owns the transcripts instead. */
        deliverTo(next: typeof receive) {
          receive = next;
        },
        sent,
        get transcript() {
          return owner.get(target)!;
        },
        get reads(): Request[] {
          return sent.filter((frame): frame is Request =>
            frame.t === "request" && frame.method === "session.messages"
          );
        },
        /** Reads of the newest page. Filling older history is separate. */
        get newestReads(): Request[] {
          return page.reads.filter(({ params }) =>
            !(params as { before?: string }).before
          );
        },
        get subscriptions() {
          return sent.filter((frame) => frame.t === "subscribe");
        },
        async open() {
          owner.setDemand(demand);
          await flush();
        },
        async connect() {
          await connection.connect();
          socket.onopen!();
          deliver({
            t: "welcome",
            protocol: PROTOCOL_VERSION,
            ...(options.resumes === false ? {} : { transcriptResume: true }),
            ...(options.digests === false
              ? {}
              : { transcriptBodyDigests: true }),
            messages: fixtureMessagePolicy,
            requests: fixtureRequests(),
            sidecar: {
              build: "b1",
              instance: "i1",
              version: "test",
              harness: { kind: "test", version: "test", url: "" },
            },
          });
          await flush();
        },
        async reply(value: unknown) {
          replyRequest(connection.rpc, page.reads.at(-1)!, value);
          await flush();
        },
        async resume(delta?: TranscriptDelta) {
          deliver({ t: "transcript.resume", sessionID: SESSION, delta });
          await flush();
        },
        content(event: ContentOp, clock: ContentClock) {
          deliver({ t: "content", sessionID: SESSION, event, clock });
        },
        stop() {
          owner.stop();
          connection.stop();
          cache.close();
        },
      };
      pages.push(page);
      return page;
    },
    stop() {
      for (const page of pages) page.stop();
    },
  };
}
const clock = (seq: number, epoch = "e1"): ContentClock => ({ epoch, seq });
const firstPage = (seq = 5) =>
  withDigests({
    ...fixturePage(SESSION, rows, undefined, session, clock(seq)),
    older: "before:m1",
    questionTurns: [{ turnID: "m1", firstID: "m1", lastID: "m2", calls: [] }],
    turns: { m1: { boundary: { turnID: "m1", complete: true } } },
  });
const position = (seq = 5): TranscriptPosition => ({
  clock: clock(seq),
  version: { generation: 0, revision: 0 },
});
/** View the session once, as an ordinary first visit. */
async function visit(web: ReturnType<typeof browser>, page = firstPage()) {
  const first = web.page();
  await first.open();
  await first.connect();
  await first.reply(page);
  assertEquals(first.transcript.state.syncState, "live");
  return first;
}

Deno.test("an unchanged reload paints before the server connects and reads no messages", async () => {
  const web = browser();
  try {
    await visit(web);
    const page = web.page();
    await page.open();
    // No socket exists yet.
    assertEquals(page.sent, []);
    const { state } = page.transcript;
    assertEquals(state.messageIDs, ["m1", "m2", "m3", "m4"]);
    assertEquals(state.syncState, "cached");
    assertEquals(state.loading, false);
    assertEquals(state.info?.title, "Saved title");
    assertEquals(state.latestPrompt?.id, "m4");
    assertEquals(state.questionTurns?.map(({ turnID }) => turnID), ["m1"]);

    await page.connect();
    assertEquals(page.subscriptions, [
      { t: "subscribe", sessionID: SESSION, from: position() },
    ]);
    const painted = state.messagesByID.m4;
    await page.resume({ from: position(), clock: clock(5), events: [] });
    assertEquals(page.newestReads, []);
    assertEquals(state.syncState, "live");
    assertEquals(state.clock, clock(5));
    assertEquals(state.olderCursor, "before:m1");
    assertEquals(state.exhausted, false);
    assertStrictEquals(state.messagesByID.m4, painted);

    // It is an ordinary live transcript: changes apply and paging continues.
    page.content({ op: "message.upsert", message: user("m5", 5) }, clock(6));
    assertEquals(state.messageIDs.at(-1), "m5");
    const older = page.transcript.older();
    await flush();
    const read = page.reads.at(-1)!.params as {
      before: string;
      known: [string, string][];
    };
    assertEquals(read.before, "before:m1");
    assertEquals(read.known.map(([id]) => id).sort(), ["m1", "m2", "m3", "m4"]);
    await page.reply(withDigests({
      ...fixturePage(SESSION, [user("m0", 0)], undefined, session, clock(6)),
    }));
    await older;
    assertEquals(state.messageIDs[0], "m0");
    assertEquals(state.exhausted, true);
  } finally {
    web.stop();
  }
});

Deno.test("a reload receives only the changes it missed, including the rest of a streaming reply", async () => {
  const web = browser();
  const stream = (version: number) => ({
    epoch: "stream",
    generation: 1,
    version,
    mode: "appendable" as const,
  });
  const paragraph = (text: string) => ({
    b: "paragraph" as const,
    inline: [{ i: "text" as const, text }],
  });
  const writing: AssistantMessage = {
    id: "r1",
    sessionID: SESSION,
    role: "assistant",
    replyTo: "m4",
    time: { created: 5 },
    agent: "build",
    model: { provider: "p", model: "m" },
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: null,
    interrupted: false,
    parts: [{
      kind: "text",
      id: "r1-t",
      synthetic: false,
      blocks: [paragraph("one")],
      stream: stream(1),
    }],
  };
  const append = (version: number, text: string): ContentOp => ({
    op: "part.blocks",
    messageID: "r1",
    partID: "r1-t",
    baseVersion: version - 1,
    from: version - 1,
    blocks: [paragraph(text)],
    stream: stream(version),
  });
  try {
    const first = await visit(web);
    first.content({ op: "message.upsert", message: writing }, clock(6));
    first.content(append(2, "two"), clock(7));
    // The page goes away in the middle of the reply.
    first.owner.flushCache();
    await flush();

    const page = web.page();
    await page.open();
    await page.connect();
    assertEquals(page.subscriptions[0], {
      t: "subscribe",
      sessionID: SESSION,
      from: position(7),
    });
    const missed: TranscriptDelta = {
      from: position(7),
      clock: clock(9),
      events: [
        { clock: clock(8), event: append(3, "three") },
        {
          clock: clock(9),
          event: { op: "message.upsert", message: user("m6", 6) },
        },
      ],
    };
    await page.resume(missed);
    assertEquals(page.newestReads, []);
    for (const { event, clock } of missed.events) first.content(event, clock);
    // Same content as the page that never went away.
    assertEquals(
      page.transcript.state.content.messages,
      first.transcript.state.content.messages,
    );
    assertEquals(page.transcript.state.clock, clock(9));
    assertEquals(
      page.cache.transcript(SESSION)?.resume?.position,
      position(9),
    );
  } finally {
    web.stop();
  }
});

Deno.test("a refused position falls back to a page that omits every unchanged body", async () => {
  const web = browser();
  try {
    await visit(web);
    const page = web.page();
    await page.open();
    await page.connect();
    const { state } = page.transcript;
    const before = { ...state.messagesByID };
    await page.resume();
    assertEquals(page.reads.length, 1);
    const { known } = page.reads[0].params as { known: [string, string][] };
    assertEquals(
      new Map(known),
      new Map(rows.map((row) => [row.id, digest(row)])),
    );
    // Still painted, still quiet.
    assertEquals(state.messageIDs, ["m1", "m2", "m3", "m4"]);
    assertEquals(state.loading, false);

    const edited = user("m3", 3, "edited while away");
    const fresh = {
      ...fixturePage(
        SESSION,
        [rows[0], rows[1], edited, rows[3], user("m5", 5)],
        undefined,
        session,
        clock(0, "e2"),
      ),
    };
    await page.reply(withDigests(fresh, [edited, fresh.items[4]]));
    assertEquals(state.syncState, "live");
    assertEquals(state.content.messages, fresh.items);
    assertStrictEquals(state.messagesByID.m1, before.m1);
    assertEquals(state.clock, clock(0, "e2"));
  } finally {
    web.stop();
  }
});

Deno.test("session facts and messages stay on screen through both kinds of resume", async () => {
  for (const hit of [true, false]) {
    const web = browser();
    try {
      await visit(web);
      const page = web.page();
      await page.open();
      const seen: string[] = [];
      const { state } = page.transcript;
      const release = page.transcript.subscribe(() => {
        if (!state.info) seen.push("info");
        if (!state.messageIDs.length) seen.push("messages");
        if (!state.latestPrompt) seen.push("latestPrompt");
        if (!state.questionTurns?.length) seen.push("questionTurns");
        if (state.loading) seen.push("loading");
      });
      await page.connect();
      await page.resume(
        hit ? { from: position(), clock: clock(5), events: [] } : undefined,
      );
      if (!hit) await page.reply(firstPage(9));
      release();
      assertEquals(state.syncState, "live");
      assertEquals(seen, []);
    } finally {
      web.stop();
    }
  }
});

Deno.test("a reply that names a body no longer held is read again in full", async () => {
  const web = browser();
  try {
    await visit(web);
    const page = web.page();
    await page.open();
    await page.connect();
    await page.resume();
    const fresh = withDigests(
      fixturePage(SESSION, [...rows, user("m5", 5)], undefined, session),
      [],
    );
    await page.reply(fresh);
    assertEquals(page.transcript.state.messageIDs, ["m1", "m2", "m3", "m4"]);
    assertEquals(page.transcript.state.error, undefined);
    void page.transcript.refetch();
    await flush();
    const retry = page.reads.at(-1)!.params as { known: unknown[] };
    assertEquals(retry.known, []);
    await page.reply({ ...fresh, items: [...rows, user("m5", 5)] });
    assertEquals(page.transcript.state.messageIDs.at(-1), "m5");
  } finally {
    web.stop();
  }
});

Deno.test("servers without resume or digests get the plain page request", async () => {
  const web = browser();
  try {
    await visit(web);
    const page = web.page({ resumes: false, digests: false });
    await page.open();
    await page.connect();
    assertEquals(page.subscriptions, [{ t: "subscribe", sessionID: SESSION }]);
    assertEquals(page.reads.map(({ params }) => params), [
      { sessionID: SESSION },
    ]);
  } finally {
    web.stop();
  }
});

Deno.test("a saved position never passes a missed change", async () => {
  const web = browser();
  try {
    const page = await visit(web);
    page.content({ op: "message.upsert", message: user("m5", 5) }, clock(6));
    // Change 7 is missing, so 8 must not move the position.
    page.content({ op: "message.upsert", message: user("m7", 7) }, clock(8));
    page.owner.flushCache();
    await flush();
    const stored = await new LocalCache("http://example.test", {
      storage: web.storage,
      principalStore: { getItem: () => "fixture", setItem() {} },
    }).loadTranscript(SESSION);
    assert(stored);
    assert((stored.resume?.position.clock.seq ?? 0) <= 6);
    assertEquals(stored.items.some(({ id }) => id === "m7"), false);
  } finally {
    web.stop();
  }
});

Deno.test("a transcript is stored when it loads, and stored again only after a change", async () => {
  const web = browser();
  const writes: string[] = [];
  const put = web.storage.put;
  web.storage.put = (store, key, value) => {
    if (store === "transcripts") writes.push(key.at(-1)!);
    return put(store, key, value);
  };
  try {
    const page = await visit(web);
    assertEquals(writes, [SESSION]);
    page.owner.flushCache();
    assertEquals(writes, [SESSION]);
    page.content({ op: "message.remove", messageID: "m4" }, clock(6));
    page.owner.flushCache();
    assertEquals(writes, [SESSION, SESSION]);
    assertEquals(
      page.cache.transcript(SESSION)?.items.map(({ id }) => id),
      ["m1", "m2", "m3"],
    );
  } finally {
    web.stop();
  }
});

Deno.test("content of one principal is never saved under another", async () => {
  const web = browser();
  try {
    const page = await visit(web);
    page.content({ op: "message.upsert", message: user("m5", 5) }, clock(6));
    page.cache.setPrincipal("somebody-else");
    page.owner.flushCache();
    await flush();
    assertEquals(page.cache.transcript(SESSION), undefined);
    assertEquals(await page.cache.loadTranscript(SESSION), undefined);
  } finally {
    web.stop();
  }
});

Deno.test("a session this page already released is read at once, without asking to resume", async () => {
  const web = browser();
  try {
    const page = await visit(web);
    page.transcript.temperature("cold");
    page.sent.length = 0;
    page.transcript.temperature("screen");
    await flush();
    assertEquals(page.transcript.state.syncState, "cached");
    assertEquals(page.subscriptions, [{ t: "subscribe", sessionID: SESSION }]);
    assertEquals(page.reads.length, 1);
    assertEquals(
      (page.reads[0].params as { known: unknown[] }).known.length,
      4,
    );
  } finally {
    web.stop();
  }
});

Deno.test("the connection is busy until the active session has synchronized", async () => {
  const web = browser();
  try {
    // The whole history fits, so nothing more is read after the first page.
    const first = await visit(web, { ...firstPage(), older: null });
    assertEquals(first.busy, [true, false]);

    const page = web.page();
    await page.open();
    assertEquals(page.busy, []);
    await page.connect();
    assertEquals(page.connection.foregroundBusy, true);
    await page.resume({ from: position(), clock: clock(5), events: [] });
    assertEquals(page.connection.foregroundBusy, false);
    assertEquals(page.busy, [true, false]);
  } finally {
    web.stop();
  }
});

for (const known of ["nothing", "deleted entry", "deleted route"] as const) {
  Deno.test(`an open route reads on connect unless it is known to be deleted: ${known}`, async () => {
    const web = browser();
    try {
      const page = web.page();
      const session = createSession(
        () => page.connection,
        () =>
          known === "deleted entry"
            ? {
              ...shellEntry(SESSION, "/p"),
              deleted: { at: 1, how: "provider" },
            }
            : undefined,
      );
      page.deliverTo((frame) => session.receive("server", frame));
      try {
        session.open({
          ...target,
          ...(known === "deleted route" ? { metadataOnly: true as const } : {}),
        });
        await page.connect();
        assertEquals(page.newestReads.length, known === "nothing" ? 1 : 0);
      } finally {
        session.stop();
      }
    } finally {
      web.stop();
    }
  });
}

for (const cached of [true, false]) {
  Deno.test(`the selected session synchronizes on connect, before any index or inbox (${cached ? "saved" : "new"})`, async () => {
    const web = browser();
    try {
      if (cached) await visit(web);
      const page = web.page();
      const session = createSession(
        () => page.connection,
        () => undefined,
        createState,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        () => page.cache,
      );
      page.deliverTo((frame) => session.receive("server", frame));
      try {
        session.open(target);
        await flush();
        assertEquals(page.sent, []);
        // Only the welcome has arrived: no index.snapshot, no inbox.
        await page.connect();
        assertEquals(page.subscriptions.length, 1);
        if (cached) {
          assertEquals(page.subscriptions[0], {
            t: "subscribe",
            sessionID: SESSION,
            from: position(),
          });
          assertEquals(page.newestReads, []);
          await page.resume({ from: position(), clock: clock(5), events: [] });
        } else {
          assertEquals(page.newestReads.length, 1);
          assertEquals(session.state.loading, true);
          await page.reply(firstPage());
        }
        assertEquals(
          session.state.content.messages.map(({ id }) => id),
          ["m1", "m2", "m3", "m4"],
        );
        assertEquals(session.state.loading, false);
        // Its own record names its folder, so catalogs need no index either.
        assert(session.models);
        assertEquals(session.state.info?.directory, "/p");

        // Switching never waits either, even with no index yet.
        session.open({ ...target, sessionID: "s2" });
        assertEquals(
          (page.newestReads.at(-1)!.params as { sessionID: string }).sessionID,
          "s2",
        );
      } finally {
        session.stop();
      }
    } finally {
      web.stop();
    }
  });
}

Deno.test("a session being opened reads at once, ahead of the one still on screen", async () => {
  const web = browser();
  try {
    const page = web.page();
    const incoming = { ...target, sessionID: "s2" };
    // A page load whose route has no known place yet: nothing is selected.
    page.owner.setDemand({ sessions: [], incoming: target });
    await page.connect();
    const readIDs = () =>
      page.newestReads.map(({ params }) =>
        (params as { sessionID: string }).sessionID
      );
    assertEquals(readIDs(), [SESSION]);
    assertEquals(page.connection.foregroundBusy, true);
    // Navigation commits: the same read serves the selected session.
    page.owner.setDemand(demand);
    assertEquals(readIDs(), [SESSION]);
    assertEquals(page.transcript.state.temperature, "screen");
    // The user moves on before that read has been answered.
    page.owner.setDemand({ ...demand, incoming });
    assertEquals(readIDs(), [SESSION, "s2"]);
    assertEquals(page.transcript.state.temperature, "screen");
  } finally {
    web.stop();
  }
});

Deno.test("an early read of a session that is gone raises no notice; the pane says so once shown", async () => {
  const web = browser();
  try {
    const reports: unknown[] = [];
    const page = web.page({
      reportOperation: (report) => void reports.push(report),
    });
    const refuse = async () => {
      replyRequest(
        page.connection.rpc,
        page.newestReads.at(-1)!,
        undefined,
        fixtureFailure("session.missing"),
      );
      await flush();
    };
    page.owner.setDemand({ sessions: [], incoming: target });
    await page.connect();
    assertEquals(page.newestReads.length, 1);
    await refuse();
    assertEquals(reports, []);
    assertEquals(page.connection.foregroundBusy, false);
    // Shown after all, the pane itself says so. A refusal is never retried.
    page.owner.setDemand(demand);
    await flush();
    assert(page.transcript.state.pageError);
    assertEquals(page.newestReads.length, 1);
  } finally {
    web.stop();
  }
});

Deno.test("a resumed session keeps its whole history and stays live after the user leaves it", async () => {
  const web = browser();
  try {
    await visit(web);
    const page = web.page();
    await page.open();
    await page.connect();
    await page.resume({ from: position(), clock: clock(5), events: [] });
    const { state } = page.transcript;
    // More rows than a transcript that was never opened may keep.
    for (let n = 3; n > 0; n--) {
      const older = page.transcript.older();
      await flush();
      const rows = Array.from(
        { length: 10 },
        (_, i) => user(`h${n}${i}`, (n * 10 + i) / 100),
      );
      await page.reply({
        ...withDigests(
          fixturePage(SESSION, rows, undefined, session, clock(5)),
        ),
        older: n > 1 ? `before:h${n}0` : null,
      });
      await older;
    }
    const ids = [...state.messageIDs];
    assertEquals(ids.length, 34);
    const row = state.messagesByID.m4, reads = page.reads.length;

    page.owner.setDemand({ sessions: [] });
    assertEquals(state.temperature, "warm");
    assertEquals(state.messageIDs, ids);
    page.content({ op: "message.upsert", message: user("m5", 5) }, clock(6));
    assertEquals(state.messageIDs, [...ids, "m5"]);

    page.owner.setDemand(demand);
    await flush();
    assertEquals(state.messageIDs, [...ids, "m5"]);
    assertStrictEquals(state.messagesByID.m4, row);
    assertEquals(page.reads.length, reads);
  } finally {
    web.stop();
  }
});

Deno.test("a missed resume without overlap keeps the saved rows behind a gap and fills it", async () => {
  const web = browser();
  try {
    await visit(web);
    const page = web.page();
    await page.open();
    await page.connect();
    const { state } = page.transcript;
    const kept = state.messagesByID.m1;
    await page.resume();
    assertEquals(page.newestReads.length, 1);
    await page.reply({
      ...withDigests({
        ...fixturePage(
          SESSION,
          [user("m8", 8), user("m9", 9)],
          undefined,
          session,
          clock(9, "e2"),
        ),
      }),
      older: "before:m8",
    });
    assertEquals(state.messageIDs, ["m1", "m2", "m3", "m4", "m8", "m9"]);
    assertStrictEquals(state.messagesByID.m1, kept);
    assertEquals(state.gaps.length, 1);

    // Filling it names the saved bodies, so only the missing ones travel.
    const read = page.reads.at(-1)!.params as {
      before: string;
      known: [string, string][];
    };
    assertEquals(read.before, "before:m8");
    assert(read.known.some(([id]) => id === "m4"));
    const missing = [user("m5", 5), user("m6", 6), user("m7", 7)];
    await page.reply({
      ...withDigests(
        {
          ...fixturePage(
            SESSION,
            [rows[3], ...missing],
            undefined,
            session,
            clock(9, "e2"),
          ),
        },
        missing,
      ),
      older: "before:m4",
    });
    assertEquals(state.gaps, []);
    assertEquals(
      state.messageIDs,
      ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9"],
    );
    assertStrictEquals(state.messagesByID.m1, kept);
  } finally {
    web.stop();
  }
});

Deno.test("a session that was only being opened is not kept; one that was shown is", async () => {
  const web = browser();
  try {
    const page = web.page();
    page.owner.setDemand({ sessions: [], incoming: target });
    await page.connect();
    await page.reply(firstPage());
    assertEquals(page.transcript.state.messageIDs.length, 4);
    page.owner.setDemand({ sessions: [] });
    assertEquals(page.transcript.state.temperature, "cold");
    assertEquals(page.transcript.state.messageIDs, []);

    page.owner.setDemand(demand);
    await page.reply(firstPage());
    page.owner.setDemand({ sessions: [] });
    assertEquals(page.transcript.state.temperature, "warm");
    assertEquals(page.transcript.state.messageIDs.length, 4);
  } finally {
    web.stop();
  }
});

Deno.test("a content.head arriving during reload resume reconciles cleanly once transcript.resume catches up", async () => {
  const web = browser();
  try {
    await visit(web);
    const page = web.page();
    await page.open();
    await page.connect();
    const { state } = page.transcript;
    assertEquals(state.syncState, "cached");

    // content.head arrives before transcript.resume: must not abort resume.
    page.deliver({
      t: "content.head",
      sessionID: SESSION,
      clock: clock(6),
      messageID: "m5",
    });
    await flush();
    assertEquals(page.newestReads.length, 0);
    assertEquals(state.behind, true);
    assertEquals(state.serverHead?.clock, clock(6));

    // transcript.resume catches up to seq 6: clears behind/serverHead with no page read.
    await page.resume({
      from: position(),
      clock: clock(6),
      events: [{
        clock: clock(6),
        event: { op: "message.upsert", message: user("m5", 5) },
      }],
    });
    assertEquals(page.newestReads.length, 0);
    assertEquals(state.syncState, "live");
    assertEquals(state.clock, clock(6));
    assertEquals(state.behind, false);
    assertEquals(state.serverHead, undefined);
    assertEquals(state.loadingNewer, false);
    assertEquals(state.messageIDs, ["m1", "m2", "m3", "m4", "m5"]);
  } finally {
    web.stop();
  }
});

Deno.test("a transcript.resume that settles still behind a newer content.head triggers catch-up on screen", async () => {
  const web = browser();
  try {
    await visit(web);
    const page = web.page();
    await page.open();
    await page.connect();
    const { state } = page.transcript;

    page.deliver({
      t: "content.head",
      sessionID: SESSION,
      clock: clock(7),
      messageID: "m6",
    });
    await flush();
    assertEquals(page.newestReads.length, 0);

    // Resume only reaches seq 6 while serverHead is at seq 7.
    await page.resume({
      from: position(),
      clock: clock(6),
      events: [{
        clock: clock(6),
        event: { op: "message.upsert", message: user("m5", 5) },
      }],
    });
    assertEquals(state.behind, true);
    assertEquals(state.loadingNewer, true);
    assertEquals(page.newestReads.length, 1);
    assertEquals(state.messageIDs, ["m1", "m2", "m3", "m4", "m5"]);

    await page.reply(
      withDigests({
        ...fixturePage(
          SESSION,
          [...rows, user("m5", 5), user("m6", 6)],
          undefined,
          session,
          clock(7),
        ),
        older: "before:m1",
      }),
    );
    assertEquals(state.behind, false);
    assertEquals(state.serverHead, undefined);
    assertEquals(state.loadingNewer, false);
    assertEquals(state.clock, clock(7));
    assertEquals(state.messageIDs, ["m1", "m2", "m3", "m4", "m5", "m6"]);
  } finally {
    web.stop();
  }
});

Deno.test("transcript.resume retires a stale replaced-epoch content.head without spinning catch-up", async () => {
  const web = browser();
  try {
    await visit(web);
    const page = web.page();
    await page.open();
    await page.connect();
    const { state } = page.transcript;

    // A head from a retired epoch arrives before transcript.resume settles.
    page.deliver({
      t: "content.head",
      sessionID: SESSION,
      clock: clock(9, "e0"),
      messageID: "old",
    });
    await flush();
    assertEquals(page.newestReads.length, 0);
    assertEquals(state.behind, true);

    await page.resume({
      from: position(),
      clock: clock(5),
      events: [],
    });
    assertEquals(page.newestReads.length, 0);
    assertEquals(state.behind, false);
    assertEquals(state.serverHead, undefined);
    assertEquals(state.loadingNewer, false);
    assertEquals(state.clock, clock(5));
  } finally {
    web.stop();
  }
});
