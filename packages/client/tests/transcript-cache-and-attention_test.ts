// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ManualEnvironment,
  manualEnvironment,
} from "../../../tests/support/manual-environment.ts";
import { assert, assertEquals } from "@std/assert";
import {
  type AssistantMessage,
  type AttentionEntry,
  type ClientFrame,
  entityKey,
  type EntityState,
  type InboxSnapshot,
  type Message,
  MESSAGE_PAGE_SIZE,
  MESSAGE_WINDOW_SIZE,
  type MessagePolicy,
  type UserMessage,
} from "@otk/protocol";
import { SidecarConnection } from "../connection.ts";
import { createEntityStateStore, presentedEntity } from "../entity-state.ts";
import {
  type CachedTranscript,
  createMemoryCacheStorage,
  LocalCache,
} from "../local-cache.ts";
import {
  newestCommittedWindow,
  shouldFlushCacheNow,
  shouldScheduleCacheSave,
} from "../transcript.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";
import {
  canAdmitTranscriptJob,
  createTranscripts,
  MAX_WARM_FINISHED,
  selectAttentionWarm,
  selectSupervisionRetained,
  type TranscriptClock,
} from "../transcripts.ts";
import {
  connectRequests,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";

const msg = (
  sessionID: string,
  id: string,
  created: number,
  text = id,
): UserMessage => ({
  id,
  sessionID,
  role: "user",
  time: { created },
  parts: [{
    id: `${id}-p`,
    kind: "text",
    synthetic: false,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text }] }],
  }],
});

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function manualClock() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: TranscriptClock = {
    now: () => now,
    set: (run, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clear: (id) => {
      timers.delete(id as number);
    },
  };
  return {
    clock,
    advance(ms: number) {
      now += ms;
      for (const [id, entry] of [...timers]) {
        if (entry.at <= now) {
          timers.delete(id);
          entry.run();
        }
      }
    },
  };
}

function emptyInbox(
  attention?: InboxSnapshot["attention"],
): InboxSnapshot {
  return {
    projects: [],
    tasks: [],
    seen: {},
    finishes: {},
    pathTemplates: [],
    ...(attention ? { attention } : {}),
  };
}

function fixture(options?: {
  policy?: MessagePolicy;
  cache?: LocalCache;
  principal?: string;
  retainEntry?: Parameters<typeof createTranscripts>[0]["retainEntry"];
  environment?: ManualEnvironment;
}) {
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
  const subscriptions = new Set<string>();
  const time = manualClock();
  const storage = createMemoryCacheStorage();
  const cache = options?.cache ?? new LocalCache("http://example.test", {
    storage,
    principalStore: { getItem: () => null, setItem() {} },
    now: () => time.clock.now(),
  });
  if (options?.principal !== undefined) cache.setPrincipal(options.principal);
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, options?.policy ? { messages: options.policy } : {});
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = (frame) => {
    if (frame.t === "request" && frame.method === "session.messages") {
      requests.push(frame);
    }
  };
  connection.subscribe = (sessionID, active) => {
    if (active) subscriptions.add(sessionID);
    else subscriptions.delete(sessionID);
  };
  connectRequests(connection.rpc);
  const owner = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
    clock: time.clock,
    localCache: () => cache,
    retainEntry: options?.retainEntry,
    environment: options?.environment,
  });
  return {
    owner,
    requests,
    subscriptions,
    connection,
    cache,
    storage,
    time,
    stop() {
      owner.stop();
      connection.rpc.close();
      cache.close();
    },
  };
}

Deno.test("newestCommittedWindow caps at 50 committed rows and excludes uncommitted Sends", () => {
  const projection = createTranscriptProjection();
  const rows = Array.from({ length: 65 }, (_, i) => msg("s1", `m${i}`, i));
  projection.reset(rows);
  projection.send({
    intent: { clientID: "browser", key: "local-1" },
    phase: "pending",
    message: msg("s1", "local-send", 999),
  });
  const snapshot = newestCommittedWindow(projection, MESSAGE_WINDOW_SIZE);
  assertEquals(snapshot.length, MESSAGE_WINDOW_SIZE);
  assertEquals(snapshot[0].id, "m15");
  assertEquals(snapshot.at(-1)?.id, "m64");
});

Deno.test("cold boot paints cached transcript synchronously on frame 0 before welcome and refreshes quietly", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = {
    value: "alice",
    getItem: () => "alice",
    setItem() {},
  };
  const primed = new LocalCache("http://example.test", {
    storage,
    principalStore,
  });
  await primed.saveTranscript("s1", [msg("s1", "m1", 1), msg("s1", "m2", 2)]);

  const f = fixture({ cache: primed });
  try {
    const target = { sidecarId: "server", sessionID: "s1" };
    // Before WS welcome arrives (policy is undefined): frame-0 synchronous paint!
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/p" },
      sessions: [target],
      selected: target,
    });
    const t = f.owner.get(target)!;
    assert(t);
    assertEquals(t.state.temperature, "screen");
    assertEquals(t.state.syncState, "cached");
    assertEquals(t.state.loading, false);
    assertEquals(t.state.continuity, "ready");
    assertEquals(t.state.messageIDs, ["m1", "m2"]);
    assertEquals(f.requests.length, 0);

    // Welcome arrives with matching principal: quietly starts newest read with zero loader flash.
    f.owner.receive(
      "server",
      {
        t: "welcome",
        messages: fixtureMessagePolicy,
        requests: { principal: "alice" },
      } as never,
      true,
    );
    assertEquals(f.requests.length, 1);
    assertEquals(t.state.loading, false);
    assertEquals(t.state.syncState, "cached");
    assertEquals(t.state.messageIDs, ["m1", "m2"]);

    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      fixturePage("s1", [
        msg("s1", "m1", 1),
        msg("s1", "m2", 2),
        msg("s1", "m3", 3),
      ]),
    );
    await flush();
    assertEquals(t.state.syncState, "live");
    assertEquals(t.state.messageIDs, ["m1", "m2", "m3"]);
  } finally {
    f.stop();
  }
});

for (const welcomed of [false, true]) {
  Deno.test(`abandoned cached preview-only selection releases its body without a lease or read: welcomed=${welcomed}`, async () => {
    const leases: number[] = [];
    const f = fixture({
      policy: welcomed ? fixtureMessagePolicy : undefined,
      principal: "alice",
      retainEntry: () => {
        const index = leases.push(0) - 1;
        return () => leases[index]++;
      },
    });
    const target = { sidecarId: "server", sessionID: "a" };
    try {
      await f.cache.saveTranscript("a", [msg("a", "cached", 1)]);
      f.owner.setDemand({ sessions: [], previewSelected: target });
      const transcript = f.owner.get(target)!;
      assertEquals(transcript.state.temperature, "screen");
      assertEquals(transcript.state.messageIDs, ["cached"]);
      assertEquals(f.requests, []);
      assertEquals(f.subscriptions.size, 0);
      f.owner.projectsChanged("server");
      assertEquals(f.requests, []);
      f.owner.setDemand({ sessions: [] });
      f.owner.projectsChanged("server");
      if (!welcomed) {
        f.owner.receive("server", {
          t: "welcome",
          messages: fixtureMessagePolicy,
          requests: { principal: "alice" },
        } as never, true);
      }
      f.owner.setDemand({ sessions: [] });
      await flush();
      assertEquals(transcript.state.temperature, "cold");
      assertEquals(transcript.state.messageIDs, []);
      assertEquals(Object.keys(transcript.state.messagesByID), []);
      assertEquals(Object.keys(transcript.state.repliesByID), []);
      assertEquals(f.requests, []);
      assertEquals(f.subscriptions.size, 0);
      assertEquals(leases, []);
    } finally {
      f.stop();
    }
  });
}

Deno.test("selected cached history waiting for welcome retains its entry lease", async () => {
  const leases: number[] = [];
  const f = fixture({
    principal: "alice",
    retainEntry: () => {
      const index = leases.push(0) - 1;
      return () => leases[index]++;
    },
  });
  const target = { sidecarId: "server", sessionID: "a" };
  const demand = { sessions: [target], selected: target };
  try {
    await f.cache.saveTranscript("a", [msg("a", "cached", 1)]);
    f.owner.setDemand(demand);
    const transcript = f.owner.get(target)!;
    f.owner.projectsChanged("server");
    f.owner.setDemand(demand);
    assertEquals(transcript.state.temperature, "screen");
    assertEquals(transcript.state.messageIDs, ["cached"]);
    assertEquals(leases, [0]);
    assertEquals(f.requests, []);
    assertEquals(f.subscriptions.size, 0);
    f.owner.receive("server", {
      t: "welcome",
      messages: fixtureMessagePolicy,
      requests: { principal: "alice" },
    } as never, true);
    assertEquals(f.requests.length, 1);
    assertEquals(leases, [0]);
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      fixturePage("a", [msg("a", "cached", 1)]),
    );
    await flush();
    f.owner.setDemand({ sessions: [] });
    assertEquals(transcript.state.temperature, "warm");
    assertEquals(transcript.state.messageIDs, ["cached"]);
    assertEquals(leases, [0]);
    f.owner.stop();
    assertEquals(leases, [1]);
  } finally {
    f.stop();
  }
});

Deno.test("switch A -> B -> A keeps opened history live while LocalCache retains its newest 50 rows", async () => {
  const policy: MessagePolicy = { ...fixtureMessagePolicy, coolms: 100 };
  const f = fixture({ policy, principal: "alice" });
  try {
    const aTarget = { sidecarId: "server", sessionID: "a" };
    const bTarget = { sidecarId: "server", sessionID: "b" };
    const allA = Array.from({ length: 60 }, (_, i) => msg("a", `a-${i}`, i));

    // View A and acquire 60 rows.
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/a" },
      sessions: [aTarget],
      selected: aTarget,
    });
    const a = f.owner.get(aTarget)!;
    while (f.requests.length) {
      const req = f.requests.shift()!;
      const before = (req.params as { before?: string }).before;
      replyRequest(f.connection.rpc, req, fixturePage("a", allA, before));
      await flush();
    }
    while (a.state.messageIDs.length < 60 && a.state.olderCursor) {
      const read = a.older();
      await flush();
      const req = f.requests.shift()!;
      const before = (req.params as { before?: string }).before;
      replyRequest(f.connection.rpc, req, fixturePage("a", allA, before));
      await read;
    }
    assertEquals(a.state.messageIDs.length, 60);
    const refresh = a.refetch();
    replyRequest(f.connection.rpc, f.requests.shift()!, fixturePage("a", allA));
    await refresh;

    // Switch to B past coolms: opened history stays live, independent of cache size.
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/b" },
      sessions: [bTarget],
      selected: bTarget,
    });
    assertEquals(a.state.temperature, "warm");
    f.time.advance(101);
    assertEquals(a.state.temperature, "warm");
    const cachedA = f.cache.transcript("a");
    assert(cachedA);
    assertEquals(cachedA.items.length, MESSAGE_WINDOW_SIZE);
    assertEquals(cachedA.items[0].id, "a-10");
    assertEquals(cachedA.items.at(-1)?.id, "a-59");

    // Return borrows the same live projection without a newest-page read.
    f.requests.length = 0;
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/a" },
      sessions: [aTarget],
      selected: aTarget,
    });
    assertEquals(a.state.temperature, "screen");
    assertEquals(a.state.syncState, "live");
    assertEquals(a.state.loading, false);
    assertEquals(a.state.continuity, "ready");
    assertEquals(a.state.messageIDs.length, 60);
    assertEquals(a.state.messageIDs[0], "a-0");
    assertEquals(a.state.messageIDs.at(-1), "a-59");
    assertEquals(f.requests, []);

    // Explicit newest refresh with overlap AND a revert (a-58 removed):
    // reconciles in place and removes a-58 without disjoint gaps.
    const reverted = a.refetch();
    const req = f.requests.shift()!;
    const newestOverlap = [
      ...allA.slice(50, 58),
      allA[59],
      msg("a", "a-60", 60),
    ];
    replyRequest(f.connection.rpc, req, {
      ...fixturePage("a", newestOverlap),
      older: "cursor:50",
    });
    await reverted;
    assertEquals(a.state.syncState, "live");
    assertEquals(a.state.messagesByID["a-58"], undefined);
    assert(a.state.messagesByID["a-60"]);
    assertEquals(a.state.olderCursor, null);
    assertEquals(a.state.exhausted, true);
    assertEquals(a.state.gaps, []);
  } finally {
    f.stop();
  }
});

Deno.test("opened history survives a large newest turn and coolms without a newest-page read", async () => {
  const policy = { ...fixtureMessagePolicy, coolms: 100 };
  const f = fixture({ policy, principal: "alice" });
  const target = { sidecarId: "server", sessionID: "a" };
  const demand = {
    scope: { sidecarId: "server", directory: "/a" },
    sessions: [target],
    selected: target,
  };
  const all: Message[] = Array.from(
    { length: 70 },
    (_, i) => msg("a", `a-${i}`, i),
  );
  for (let i = 70; i < 100; i++) {
    all.push({
      id: `a-${i}`,
      sessionID: "a",
      role: "assistant",
      replyTo: "a-69",
      time: { created: i },
      agent: "build",
      model: { provider: "test", model: "test" },
      tokens: {
        input: 1,
        output: 2,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: null,
      interrupted: false,
      parts: [],
      terminal: i === 99,
    });
  }
  const reply = async () => {
    const req = f.requests.shift()!;
    replyRequest(
      f.connection.rpc,
      req,
      fixturePage("a", all, (req.params as { before?: string }).before),
    );
    await flush();
  };
  try {
    f.owner.setDemand(demand);
    const a = f.owner.get(target)!;
    while (f.requests.length) await reply();
    while (a.state.messageIDs.length < 90) {
      const read = a.older();
      while (f.requests.length) await reply();
      await read;
    }
    const ids = [...a.state.messageIDs];
    const first = a.state.messagesByID[ids[0]];
    assert(ids.length >= 90);
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/b" },
      sessions: [],
    });
    f.time.advance(101);
    assertEquals(a.state.temperature, "warm");
    assertEquals(a.state.messageIDs, ids);
    f.owner.setDemand(demand);
    assertEquals(a.state.temperature, "screen");
    assertEquals(a.state.messageIDs, ids);
    assert(a.state.messagesByID[ids[0]] === first);
    assertEquals(f.requests, []);
  } finally {
    f.stop();
  }
});

Deno.test("changed principal releases non-selected live history without saving it to the new cache", async (t) => {
  const policy = { ...fixtureMessagePolicy, coolms: 100 };
  const f = fixture({ policy, principal: "alice" });
  const target = (sessionID: string) => ({ sidecarId: "server", sessionID });
  const scope = { sidecarId: "server", directory: "/a" };
  const welcome = (principal: string) =>
    f.owner.receive("server", {
      t: "welcome",
      messages: policy,
      requests: { principal },
    } as never, true);
  try {
    welcome("alice");
    f.owner.setDemand({
      scope,
      sessions: [target("a"), target("preload")],
      selected: target("a"),
    });
    while (f.requests.length) {
      const req = f.requests.shift()!;
      const { sessionID } = req.params as { sessionID: string };
      replyRequest(
        f.connection.rpc,
        req,
        fixturePage(sessionID, [msg(sessionID, `alice-${sessionID}`, 1)]),
      );
      await flush();
    }
    f.owner.setDemand({
      scope,
      sessions: [target("a"), target("preload"), target("b")],
      selected: target("b"),
    });
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      fixturePage("b", [msg("b", "alice-b", 1)]),
    );
    await flush();
    const a = f.owner.get(target("a"))!;
    const preload = f.owner.get(target("preload"))!;
    f.cache.setPrincipal("bob");
    welcome("bob");
    await t.step("previous non-selected bodies leave memory", () => {
      assertEquals(a.state.temperature, "cold");
      assertEquals(a.state.messageIDs, []);
      assertEquals(preload.state.messageIDs, []);
      assertEquals(f.subscriptions.has("a"), false);
      assertEquals(f.subscriptions.has("preload"), false);
    });
    f.owner.setDemand({ sessions: [] });
    f.time.advance(101);
    await flush();
    await t.step("previous bodies never enter bob's cache", async () => {
      for (const id of ["a", "preload", "b"]) {
        assertEquals(
          f.cache.transcript(id),
          undefined,
          `old ${id} is not saved under bob`,
        );
        assertEquals(
          await f.storage.get("transcripts", [f.cache.serverOrigin, "bob", id]),
          undefined,
        );
      }
    });
    assertEquals(
      f.requests.filter((r) =>
        (r.params as { sessionID: string }).sessionID !== "b"
      ),
      [],
    );
  } finally {
    f.stop();
  }
});

for (const preview of [false, true]) {
  Deno.test(`changed principal clears selected history and saves only the new reply: preview=${preview}`, async () => {
    const policy = { ...fixtureMessagePolicy, coolms: 100 };
    const f = fixture({ policy, principal: "alice" });
    const target = { sidecarId: "server", sessionID: "a" };
    const welcome = (principal: string) =>
      f.owner.receive("server", {
        t: "welcome",
        messages: policy,
        requests: { principal },
      } as never, true);
    try {
      welcome("alice");
      f.owner.setDemand({ sessions: [target], selected: target });
      replyRequest(
        f.connection.rpc,
        f.requests.shift()!,
        fixturePage("a", [msg("a", "alice-row", 1)]),
      );
      await flush();
      const transcript = f.owner.get(target)!;
      assertEquals(transcript.state.messageIDs, ["alice-row"]);
      if (preview) {
        f.owner.setDemand({ sessions: [], previewSelected: target });
      }
      f.cache.setPrincipal("bob");
      welcome("bob");
      assertEquals(transcript.state.messageIDs, []);
      assertEquals(transcript.state.messagesByID["alice-row"], undefined);
      assertEquals(f.cache.transcript("a"), undefined);
      if (preview) {
        assertEquals(f.requests, []);
        f.owner.setDemand({ sessions: [target], selected: target });
      }
      assertEquals(f.requests.length, 1);
      assertEquals(f.requests[0].params, { sessionID: "a" });
      replyRequest(
        f.connection.rpc,
        f.requests.shift()!,
        fixturePage("a", [msg("a", "bob-row", 2)]),
      );
      await flush();
      assertEquals(transcript.state.messageIDs, ["bob-row"]);
      assertEquals(f.cache.transcript("a")?.items.map(({ id }) => id), [
        "bob-row",
      ]);
      const saved = await f.storage.get<CachedTranscript>("transcripts", [
        f.cache.serverOrigin,
        "bob",
        "a",
      ]);
      assertEquals(saved?.items.map(({ id }) => id), ["bob-row"]);
      f.owner.setDemand({ sessions: [] });
      f.time.advance(101);
      assertEquals(transcript.state.temperature, "warm");
      assertEquals(transcript.state.messageIDs, ["bob-row"]);
      assertEquals(f.requests, []);
    } finally {
      f.stop();
    }
  });
}

Deno.test("same principal reconnect retains opened bodies and row identity while reads settle", async () => {
  const policy = { ...fixtureMessagePolicy, coolms: 100 };
  const f = fixture({ policy, principal: "alice" });
  const target = (sessionID: string) => ({ sidecarId: "server", sessionID });
  const welcome = () =>
    f.owner.receive("server", {
      t: "welcome",
      messages: policy,
      requests: { principal: "alice" },
    } as never, true);
  try {
    welcome();
    for (const id of ["a", "b"]) {
      f.owner.setDemand({ sessions: [], selected: target(id) });
      replyRequest(
        f.connection.rpc,
        f.requests.shift()!,
        fixturePage(id, [msg(id, `alice-${id}`, 1)]),
      );
      await flush();
    }
    const a = f.owner.get(target("a"))!, b = f.owner.get(target("b"))!;
    const rowA = a.state.messagesByID["alice-a"];
    const rowB = b.state.messagesByID["alice-b"];
    welcome();
    assertEquals(a.state.temperature, "warm");
    assertEquals(b.state.temperature, "screen");
    assertEquals(a.state.messageIDs, ["alice-a"]);
    assertEquals(b.state.messageIDs, ["alice-b"]);
    assert(a.state.messagesByID["alice-a"] === rowA);
    assert(b.state.messagesByID["alice-b"] === rowB);
    assertEquals([...f.subscriptions].sort(), ["a", "b"]);
  } finally {
    f.stop();
  }
});

Deno.test("the terminal-reply cache save waits out its debounce on the environment's clock", async () => {
  const environment = manualEnvironment();
  const f = fixture({
    policy: fixtureMessagePolicy,
    principal: "alice",
    environment,
  });
  const target = { sidecarId: "server", sessionID: "a" };
  const cachedIDs = () => f.cache.transcript("a")?.items.map(({ id }) => id);
  try {
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/a" },
      sessions: [target],
      selected: target,
    });
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      fixturePage("a", [msg("a", "initial", 1)]),
    );
    await flush();
    assertEquals(cachedIDs(), ["initial"]);
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      clock: { epoch: "fixture", seq: 1 },
      event: { op: "message.upsert", message: msg("a", "prompt", 2) },
    }, true);
    environment.advance(499);
    await flush();
    assertEquals(cachedIDs(), ["initial"]);
    environment.advance(1);
    await flush();
    assertEquals(cachedIDs(), ["initial", "prompt"]);
  } finally {
    f.stop();
  }
});

Deno.test("live terminal replies persist before navigation and reopen from the loaded cache on frame 0", async () => {
  const f = fixture({ policy: fixtureMessagePolicy, principal: "alice" });
  const target = { sidecarId: "server", sessionID: "a" };
  const demand = {
    scope: { sidecarId: "server", directory: "/a" },
    sessions: [target],
    selected: target,
  };
  const cachedIDs = () => f.cache.transcript("a")?.items.map(({ id }) => id);
  const receive = (message: Message, seq: number) => {
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      clock: { epoch: "fixture", seq },
      event: { op: "message.upsert", message },
    }, true);
  };
  const reply: AssistantMessage = {
    id: "reply",
    sessionID: "a",
    role: "assistant",
    replyTo: "prompt",
    time: { created: 3 },
    agent: "build",
    model: { provider: "test", model: "test" },
    tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: null,
    interrupted: false,
    parts: msg("a", "reply", 3, "Settled answer").parts,
  };
  try {
    f.owner.setDemand(demand);
    const live = f.owner.get(target)!;
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      fixturePage("a", [msg("a", "initial", 1)]),
    );
    await flush();
    assertEquals(live.state.syncState, "live");
    assertEquals(cachedIDs(), ["initial"]);

    const prompt = msg("a", "prompt", 2);
    receive(prompt, 1);
    assertEquals(cachedIDs(), ["initial"]);
    // Wait for the debounce to run; the owner is still on screen.
    await new Promise((resolve) => setTimeout(resolve, 550));
    assertEquals(cachedIDs(), ["initial", "prompt"]);

    receive(reply, 2);
    await new Promise((resolve) => setTimeout(resolve, 550));
    assertEquals(cachedIDs(), ["initial", "prompt"]);
    receive({ ...reply, terminal: true }, 3);
    assertEquals(live.state.messageIDs, ["initial", "prompt", "reply"]);
    assertEquals(cachedIDs(), ["initial", "prompt"]);
    await new Promise((resolve) => setTimeout(resolve, 550));
    assertEquals(live.state.temperature, "screen");
    assertEquals(cachedIDs(), ["initial", "prompt", "reply"]);

    const reloadedCache = new LocalCache(f.cache.serverOrigin, {
      storage: f.storage,
      principalStore: { getItem: () => "alice", setItem() {} },
    });
    assert(await reloadedCache.loadTranscript("a"));
    const reloaded = fixture({ cache: reloadedCache });
    try {
      reloaded.owner.setDemand(demand);
      const painted = reloaded.owner.get(target)!;
      assertEquals(painted.state.syncState, "cached");
      assertEquals(painted.state.loading, false);
      assertEquals(painted.state.messageIDs, ["initial", "prompt", "reply"]);
      assertEquals(
        painted.state.messagesByID.reply,
        { ...reply, terminal: true },
      );
      assertEquals(reloaded.requests.length, 0);
    } finally {
      reloaded.stop();
    }
  } finally {
    f.stop();
  }
});

for (const temperature of ["screen", "warm"] as const) {
  Deno.test(`the persisted transcript paints before the live page and stays ${temperature}`, async () => {
    const saved = fixture({ principal: "alice" });
    const target = { sidecarId: "server", sessionID: "a" };
    const cached = msg("a", "cached", 1);
    const stored = Promise.withResolvers<void>();
    const reloadedCache = new LocalCache(saved.cache.serverOrigin, {
      storage: {
        ...saved.storage,
        async get<T>(store: "sidebar" | "transcripts", key: readonly string[]) {
          await stored.promise;
          return await saved.storage.get<T>(store, key);
        },
      },
      principalStore: { getItem: () => "alice", setItem() {} },
    });
    const f = fixture({ cache: reloadedCache, policy: fixtureMessagePolicy });
    try {
      await saved.cache.saveTranscript(target.sessionID, [cached]);
      assertEquals(reloadedCache.transcript(target.sessionID), undefined);

      const owner = f.owner.restoreTarget(target);
      owner.temperature(temperature);
      assertEquals(owner.state.loading, true);
      assertEquals(owner.state.messageIDs, []);
      // The server read does not wait for browser storage.
      await flush();
      assertEquals(f.requests.length, 1);
      assertEquals(owner.state.loading, true);
      stored.resolve();
      await flush();
      assertEquals(owner.state.temperature, temperature);
      assertEquals(owner.state.loading, false);
      assertEquals(owner.state.continuity, "ready");
      assertEquals(owner.state.syncState, "cached");
      assertEquals(owner.state.messagesByID[cached.id], cached);

      const live = msg("a", "live", 2);
      replyRequest(
        f.connection.rpc,
        f.requests.shift()!,
        fixturePage("a", [live]),
      );
      await flush();
      assertEquals(owner.state.syncState, "live");
      assertEquals(owner.state.temperature, temperature);
      assertEquals(owner.state.messageIDs, [live.id]);
    } finally {
      stored.resolve();
      f.stop();
      saved.stop();
    }
  });
}

for (const reverted of [false, true]) {
  Deno.test(
    `disjoint cached rows survive newest acquisition until automatic bridging ${
      reverted ? "removes reverted rows" : "joins their range"
    }`,
    async () => {
      const f = fixture({ policy: fixtureMessagePolicy, principal: "alice" });
      try {
        const all = Array.from({ length: 31 }, (_, i) => msg("a", `m${i}`, i));
        const cached = reverted
          ? [msg("a", "old-0", 0), msg("a", "old-1", 1)]
          : all.slice(0, 2);
        await f.cache.saveTranscript("a", cached);
        const target = { sidecarId: "server", sessionID: "a" };
        f.owner.setDemand({
          scope: { sidecarId: "server", directory: "/a" },
          sessions: [target],
          selected: target,
        });
        const a = f.owner.get(target)!;
        assertEquals(a.state.syncState, "cached");
        assertEquals(a.state.messageIDs, cached.map(({ id }) => id));

        replyRequest(
          f.connection.rpc,
          f.requests.shift()!,
          fixturePage("a", all),
        );
        await flush();
        assertEquals(a.state.syncState, "live");
        assertEquals(
          a.state.messageIDs,
          [
            ...cached,
            ...all.slice(21),
          ].map(({ id }) => id),
        );
        assertEquals(
          a.state.gaps.map(({ key, newer, older }) => ({
            key,
            newer,
            older,
          })),
          [{ key: `gap:${cached[1].id}`, newer: "m21", older: cached[1].id }],
        );

        for (
          const before of reverted
            ? ["fixture:21", "fixture:11", "fixture:1"]
            : [
              "fixture:21",
              "fixture:11",
            ]
        ) {
          const request = f.requests.shift();
          assert(
            request,
            `automatic bridging continues to the cached range: ${
              JSON.stringify({
                before,
                gaps: a.state.gaps,
                olderCursor: a.state.olderCursor,
                cached: cached.filter(({ id }) => a.state.messagesByID[id]).map(
                  ({
                    id,
                  }) => id,
                ),
              })
            }`,
          );
          assertEquals((request.params as { before: string }).before, before);
          replyRequest(
            f.connection.rpc,
            request,
            fixturePage("a", all, before),
          );
          await flush();
        }
        assertEquals(a.state.messageIDs, all.map(({ id }) => id));
        assertEquals(a.state.gaps, []);
        assertEquals(a.state.olderCursor, reverted ? null : "fixture:1");
        assertEquals(a.state.exhausted, reverted);
        assertEquals(f.requests.length, 0);
        if (reverted) {
          assertEquals(a.state.messagesByID["old-0"], undefined);
          assertEquals(a.state.messagesByID["old-1"], undefined);
        }
      } finally {
        f.stop();
      }
    },
  );
}

Deno.test("a reload never paints cached queue rows and live reconcile keeps only still-waiting queue rows", async () => {
  const environment = manualEnvironment();
  const f = fixture({
    policy: fixtureMessagePolicy,
    principal: "alice",
    environment,
  });
  const queued = (id: string, created: number): UserMessage => ({
    ...msg("a", id, created),
    inbox: { delivery: "queue" },
  });
  try {
    // Saving a window containing queued items strips them from LocalCache so
    // reload paints only committed history until live state arrives.
    await f.cache.saveTranscript("a", [
      msg("a", "old", 1),
      queued("delivered", 2),
      queued("waiting", 3),
    ]);
    const target = { sidecarId: "server", sessionID: "a" };
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/a" },
      sessions: [target],
      selected: target,
    });
    const a = f.owner.get(target)!;
    assertEquals(a.state.messageIDs, ["old"]);
    assertEquals([...a.state.queuedIDs], []);
    const history = [
      msg("a", "old", 1),
      msg("a", "delivered", 10),
      ...Array.from({ length: 12 }, (_, i) => msg("a", `new${i}`, 20 + i)),
      queued("waiting", 40),
    ];
    const page = fixturePage("a", history);
    assertEquals(page.items.some(({ id }) => id === "delivered"), false);
    replyRequest(f.connection.rpc, f.requests.shift()!, page);
    await flush();
    assertEquals(a.state.syncState, "live");
    assertEquals(a.state.messagesByID["delivered"], undefined);
    assertEquals(a.state.messageIDs.at(-1), "waiting");
    assertEquals([...a.state.queuedIDs], ["waiting"]);
    // Neither delivered nor still-waiting queue rows are persisted to LocalCache.
    assertEquals(
      f.cache.transcript("a")?.items.some((m) =>
        m.id === "delivered" || m.id === "waiting"
      ),
      false,
    );
  } finally {
    f.stop();
  }
});

Deno.test("a page that could not read the queue keeps a held waiting prompt", async () => {
  const f = fixture({ policy: fixtureMessagePolicy, principal: "alice" });
  try {
    const target = { sidecarId: "server", sessionID: "a" };
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/a" },
      sessions: [target],
      selected: target,
    });
    const a = f.owner.get(target)!;
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      fixturePage("a", [
        msg("a", "old", 1),
        { ...msg("a", "waiting", 2), inbox: { delivery: "queue" } },
      ]),
    );
    await flush();
    assertEquals(a.state.messageIDs.at(-1), "waiting");
    assertEquals([...a.state.queuedIDs], ["waiting"]);

    // Reconnect and reply with a page that could not read the native queue.
    f.owner.receive("server", {
      t: "welcome",
      messages: fixtureMessagePolicy,
      requests: { principal: "alice" },
    } as never, true);
    const page = fixturePage("a", [
      msg("a", "old", 1),
      ...Array.from({ length: 12 }, (_, i) => msg("a", `new${i}`, 20 + i)),
    ]);
    page.session.notices = [{
      code: "queued-messages.unsupported",
      retry: "none",
      diagnosticID: "diagnostic",
      facts: {
        actionLabel: "Loading queued messages",
        target: { sessionID: "a" },
        reason: "Queued messages aren't available on this server.",
        origin: "session",
      },
    }];
    replyRequest(f.connection.rpc, f.requests.shift()!, page);
    await flush();
    assertEquals(a.state.syncState, "live");
    assertEquals(a.state.messageIDs.at(-1), "waiting");
    assertEquals([...a.state.queuedIDs], ["waiting"]);
  } finally {
    f.stop();
  }
});

Deno.test("a server held window of 50 keeps older overlapping cached rows and prunes covered absences", async () => {
  const f = fixture({ policy: fixtureMessagePolicy, principal: "alice" });
  try {
    const all = Array.from({ length: 61 }, (_, i) => msg("a", `m${i}`, i));
    await f.cache.saveTranscript("a", all.slice(0, 50));
    const target = { sidecarId: "server", sessionID: "a" };
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/a" },
      sessions: [target],
      selected: target,
    });
    const a = f.owner.get(target)!;
    const request = f.requests[0];
    const held = all.slice(10).filter(({ id }) => id !== "m29");
    assertEquals(held.length, MESSAGE_WINDOW_SIZE);
    f.owner.receive("server", {
      t: "load.chunk",
      request: request.ref,
      epoch: f.connection.viewEpoch,
      load: {
        id: request.ref.key,
        scope: { kind: "session-messages", sessionID: "a" },
        boundary: { kind: "page", limit: MESSAGE_PAGE_SIZE },
        generation: "pending",
        revision: 0,
        state: "loading",
      },
      data: {
        kind: "message-page",
        page: null,
        held: { generation: 0, items: held },
      },
    }, true);
    assertEquals(a.state.syncState, "cached");
    assertEquals(
      a.state.messageIDs,
      all.filter(({ id }) => id !== "m29").map(({
        id,
      }) => id),
    );
    assertEquals(a.state.messagesByID["m29"], undefined);
    assertEquals(a.state.gaps, []);
    assertEquals(a.state.exhausted, false);
    assertEquals(f.requests.length, 1);
  } finally {
    f.stop();
  }
});

Deno.test("warm retainedWindow trim remains untouched while warm", async () => {
  const f = fixture({ policy: fixtureMessagePolicy, principal: "alice" });
  try {
    const aTarget = { sidecarId: "server", sessionID: "a" };
    const allA = Array.from({ length: 70 }, (_, i) => msg("a", `a-${i}`, i));
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/a" },
      sessions: [aTarget],
      selected: aTarget,
    });
    const a = f.owner.get(aTarget)!;
    while (f.requests.length) {
      const req = f.requests.shift()!;
      const before = (req.params as { before?: string }).before;
      replyRequest(f.connection.rpc, req, fixturePage("a", allA, before));
      await flush();
    }
    while (a.state.messageIDs.length < 70 && a.state.olderCursor) {
      const read = a.older();
      await flush();
      const req = f.requests.shift()!;
      const before = (req.params as { before?: string }).before;
      replyRequest(f.connection.rpc, req, fixturePage("a", allA, before));
      await read;
    }
    // Anchor an older row and transition to warm + retained (as session-retention does).
    a.interaction.anchor({ key: "a-5", offset: 0 });
    a.temperature("warm", true);
    assertEquals(a.state.temperature, "warm");
    assert(
      a.state.messagesByID["a-5"],
      "warm retainedWindow keeps anchored row",
    );
    assert(a.state.messageIDs.length >= MESSAGE_WINDOW_SIZE);
  } finally {
    f.stop();
  }
});

Deno.test("canAdmitTranscriptJob never holds the selected session back and starts nothing else while it synchronizes", () => {
  assertEquals(
    canAdmitTranscriptJob({
      limit: 4,
      active: 4,
      activeAttention: 0,
      isSelected: true,
      isAttentionOnly: false,
      reserveForSelected: true,
      foregroundBusy: false,
    }),
    true,
  );
  // First attention job admitted into slot 2 while selected holds slot 1.
  assertEquals(
    canAdmitTranscriptJob({
      limit: 4,
      active: 1,
      activeAttention: 0,
      isSelected: false,
      isAttentionOnly: true,
      reserveForSelected: false,
      foregroundBusy: false,
    }),
    true,
  );
  // Second concurrent attention job blocked until the first finishes.
  assertEquals(
    canAdmitTranscriptJob({
      limit: 4,
      active: 2,
      activeAttention: 1,
      isSelected: false,
      isAttentionOnly: true,
      reserveForSelected: false,
      foregroundBusy: false,
    }),
    false,
  );
  const background = {
    limit: 4,
    active: 1,
    activeAttention: 0,
    isAttentionOnly: false,
    reserveForSelected: false,
  };
  // Nothing starts beside a synchronizing selected session.
  assertEquals(
    canAdmitTranscriptJob({
      ...background,
      isSelected: false,
      foregroundBusy: true,
    }),
    false,
  );
  // Background reads that already fill every slot do not delay it.
  assertEquals(
    canAdmitTranscriptJob({
      ...background,
      active: 4,
      isSelected: true,
      foregroundBusy: true,
    }),
    true,
  );
  assertEquals(
    canAdmitTranscriptJob({
      ...background,
      limit: undefined,
      isSelected: true,
      foregroundBusy: true,
    }),
    true,
  );
  assertEquals(
    canAdmitTranscriptJob({
      ...background,
      active: 4,
      isSelected: false,
      foregroundBusy: false,
    }),
    false,
  );
  // Attention job cannot steal the last slot reserved for selected when concurrency >= 2.
  assertEquals(
    canAdmitTranscriptJob({
      limit: 2,
      active: 1,
      activeAttention: 0,
      isSelected: false,
      isAttentionOnly: true,
      reserveForSelected: true,
      foregroundBusy: false,
    }),
    false,
  );
});

Deno.test("inbox.snapshot.attention warms sessions one at a time after the selected session, and cools them when resolved", async () => {
  const policy: MessagePolicy = {
    ...fixtureMessagePolicy,
    concurrency: 4,
    coolms: 100,
  };
  const f = fixture({ policy, principal: "alice" });
  try {
    const selectedTarget = { sidecarId: "server", sessionID: "sel" };
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/p" },
      sessions: [selectedTarget],
      selected: selectedTarget,
    });
    assertEquals(f.requests.length, 1);
    assertEquals(
      (f.requests[0].params as { sessionID: string }).sessionID,
      "sel",
    );

    // Server sends inbox.snapshot with 3 attention sessions.
    f.owner.receive(
      "server",
      {
        t: "inbox.snapshot",
        generation: "g1",
        revision: 1,
        inbox: emptyInbox([
          { sessionID: "att1", kinds: ["permission"] },
          { sessionID: "att2", kinds: ["question"] },
          { sessionID: "att3", kinds: ["finished"] },
        ]),
      },
      true,
    );

    // Attention waits for the selected session to synchronize.
    assertEquals(
      f.requests.map((r) => (r.params as { sessionID: string }).sessionID),
      ["sel"],
    );
    replyRequest(
      f.connection.rpc,
      f.requests.shift()!,
      fixturePage("sel", [msg("sel", "m1", 1)]),
    );
    await flush();
    // Then only one attention session is read at a time.
    assertEquals(
      f.requests.map((r) => (r.params as { sessionID: string }).sessionID),
      ["att1"],
    );
    assertEquals(
      f.owner.get({ sidecarId: "server", sessionID: "att1" })?.state
        .temperature,
      "warm",
    );
    assertEquals(
      f.owner.get({ sidecarId: "server", sessionID: "att2" })?.state
        .temperature,
      "warm",
    );

    // Completing att1's read admits att2 next.
    const att1Req = f.requests.shift()!;
    replyRequest(
      f.connection.rpc,
      att1Req,
      fixturePage("att1", [msg("att1", "m1", 1)]),
    );
    await flush();
    assertEquals(
      f.requests.map((r) => (r.params as { sessionID: string }).sessionID),
      ["att2"],
    );

    // Resolving attention removes att1/att2/att3 from warm -> cools them to cold.
    f.owner.receive(
      "server",
      {
        t: "inbox.snapshot",
        generation: "g1",
        revision: 2,
        inbox: emptyInbox([]),
      },
      true,
    );
    assertEquals(
      f.owner.get({ sidecarId: "server", sessionID: "att1" })?.state
        .temperature,
      "cold",
    );
    assertEquals(
      f.owner.get({ sidecarId: "server", sessionID: "att2" })?.state
        .temperature,
      "cold",
    );
    // att1 had a live baseline before cooling, so its newest window was cached in LocalCache.
    assertEquals(f.cache.transcript("att1")?.items.map((m) => m.id), ["m1"]);
  } finally {
    f.stop();
  }
});

Deno.test("principal mismatch on welcome clears cached preview and session deletion removes LocalCache entry", async () => {
  const storage = createMemoryCacheStorage();
  const primed = new LocalCache("http://example.test", {
    storage,
    principalStore: { getItem: () => "alice", setItem() {} },
  });
  await primed.saveTranscript("s1", [msg("s1", "m1", 1)]);

  let deleted = false;
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = (frame) => {
    if (frame.t === "request" && frame.method === "session.messages") {
      requests.push(frame);
    }
  };
  connection.subscribe = () => {};
  connectRequests(connection.rpc);
  const owner = createTranscripts({
    connection: () => connection,
    entry: (_s, id) =>
      id === "s1" && deleted
        ? {
          id: "s1",
          directory: "/p",
          title: "Deleted",
          projectID: "p",
          timeCreated: 1,
          timeUpdated: 1,
          status: "idle",
          attention: {
            permissions: 0,
            questions: 0,
            childPermissions: 0,
            childQuestions: 0,
          },
          digest: { state: "ready", revision: 0, turns: {} },
          archived: false,
          deleted: { at: 1, how: "otk" as const },
        }
        : undefined,
    localCache: () => primed,
  });
  try {
    const target = { sidecarId: "server", sessionID: "s1" };
    owner.setDemand({
      scope: { sidecarId: "server", directory: "/p" },
      sessions: [target],
      selected: target,
    });
    const t = owner.get(target)!;
    assertEquals(t.state.syncState, "cached");
    assertEquals(t.state.messageIDs, ["m1"]);

    // Welcome arrives with a different principal: clears cached preview before reading.
    primed.setPrincipal("bob");
    owner.receive(
      "server",
      {
        t: "welcome",
        messages: fixtureMessagePolicy,
        requests: { principal: "bob" },
      } as never,
      true,
    );
    assertEquals(t.state.messageIDs, []);
    assertEquals(t.state.syncState, "idle");
    assertEquals(t.state.loading, true);

    replyRequest(
      connection.rpc,
      requests.shift()!,
      fixturePage("s1", [msg("s1", "bob-m1", 2)]),
    );
    await flush();
    assertEquals(primed.transcript("s1")?.items.map((m) => m.id), ["bob-m1"]);

    // Session deletion evicts cached transcript from LocalCache.
    deleted = true;
    owner.receive(
      "server",
      { t: "index.snapshot", rev: 1, entries: [] },
      true,
    );
    await flush();
    assertEquals(primed.transcript("s1"), undefined);
    assertEquals(await primed.loadTranscript("s1"), undefined);
  } finally {
    owner.stop();
    connection.rpc.close();
    primed.close();
  }
});

Deno.test("coolms grace keeps recently viewed session warm and resumes via transcript.resume with zero session.messages reads", async () => {
  const policy: MessagePolicy = { ...fixtureMessagePolicy, coolms: 100 };
  const f = fixture({ policy, principal: "alice" });
  try {
    const aTarget = { sidecarId: "server", sessionID: "a" };
    const bTarget = { sidecarId: "server", sessionID: "b" };
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/a" },
      sessions: [aTarget],
      selected: aTarget,
    });
    const a = f.owner.get(aTarget)!;
    const req = f.requests.shift()!;
    const page = fixturePage("a", [msg("a", "m1", 1)], undefined, undefined, {
      epoch: "e1",
      seq: 5,
    });
    replyRequest(f.connection.rpc, req, page);
    await flush();
    assertEquals(a.state.syncState, "live");

    // Switch to B and stay within coolms grace.
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/b" },
      sessions: [bTarget],
      selected: bTarget,
    });
    f.requests.length = 0;
    f.time.advance(50);
    assertEquals(a.state.temperature, "warm");

    // Reconnect welcome + transcript.resume delta while warm: zero session.messages reads!
    f.connection.resumingTranscript = (id) => id === "a";
    f.owner.receive(
      "server",
      {
        t: "welcome",
        messages: policy,
        requests: { principal: "alice" },
      } as never,
      true,
    );
    f.owner.receive(
      "server",
      {
        t: "transcript.resume",
        sessionID: "a",
        delta: {
          from: { clock: { epoch: "e1", seq: 5 }, version: page.version },
          clock: { epoch: "e1", seq: 6 },
          events: [{
            clock: { epoch: "e1", seq: 6 },
            event: { op: "message.upsert", message: msg("a", "m2", 2) },
          }],
        },
      },
      true,
    );
    // Switch back to A within coolms: already live with m1 + m2 and 0 session.messages reads.
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/a" },
      sessions: [aTarget],
      selected: aTarget,
    });
    assertEquals(a.state.temperature, "screen");
    assertEquals(a.state.messageIDs, ["m1", "m2"]);
    assertEquals(
      f.requests.filter((r) =>
        (r.params as { sessionID: string }).sessionID === "a"
      ),
      [],
    );
  } finally {
    f.stop();
  }
});

Deno.test("selectSupervisionRetained keeps all blocked and working sessions and caps 500 historical finished sessions", () => {
  const candidates: EntityState[] = [
    ...Array.from(
      { length: 6 },
      (_, i) => presentedEntity("session", `blk-${i}`, "blocked"),
    ),
    ...Array.from(
      { length: 5 },
      (_, i) => presentedEntity("session", `wrk-${i}`, "working"),
    ),
    ...Array.from({ length: 500 }, (_, i) => ({
      ...presentedEntity(
        "session",
        `hist-${String(i).padStart(3, "0")}`,
        "finished",
      ),
      terminal: 1000 + i,
      terminalOrigin: "historical" as const,
    })),
  ];
  const selected = selectSupervisionRetained(candidates);
  assertEquals(selected.size, 6 + 5 + MAX_WARM_FINISHED);
  for (let i = 0; i < 6; i++) assert(selected.has(`blk-${i}`));
  for (let i = 0; i < 5; i++) assert(selected.has(`wrk-${i}`));
  for (let i = 496; i < 500; i++) {
    assert(selected.has(`hist-${String(i).padStart(3, "0")}`));
  }
  assertEquals(selected.has("hist-000"), false);

  // Live finishes take priority over historical finishes even with smaller timestamps.
  const withLive = selectSupervisionRetained([
    ...candidates,
    {
      ...presentedEntity("session", "live-1", "finished"),
      terminal: 50,
      terminalOrigin: "live",
    },
    {
      ...presentedEntity("session", "live-2", "finished"),
      terminal: 60,
    },
  ], { liveFinishes: new Set(["live-2"]) });
  assertEquals(withLive.size, 6 + 5 + MAX_WARM_FINISHED);
  assert(withLive.has("live-1"));
  assert(withLive.has("live-2"));
  assert(withLive.has("hist-499"));
  assert(withLive.has("hist-498"));
  assertEquals(withLive.has("hist-497"), false);
});

Deno.test("selectAttentionWarm keeps urgent attention entries and caps finished-only entries", () => {
  const entries: AttentionEntry[] = [
    ...Array.from({ length: 500 }, (_, i) => ({
      sessionID: `fin-${i}`,
      kinds: ["finished" as const],
    })),
    { sessionID: "perm-1", kinds: ["permission"] },
    { sessionID: "q-1", kinds: ["question", "finished"] },
  ];
  const entities = new Map<string, EntityState>(
    Array.from({ length: 500 }, (_, i) => [
      `fin-${i}`,
      {
        ...presentedEntity("session", `fin-${i}`, "finished"),
        terminal: i,
        terminalOrigin: "historical" as const,
      },
    ]),
  );
  const selected = selectAttentionWarm(entries, {
    entity: (id) => entities.get(id),
  });
  assertEquals(selected, [
    "perm-1",
    "q-1",
    "fin-499",
    "fin-498",
    "fin-497",
    "fin-496",
  ]);
});

Deno.test("createTranscripts bounds 500 historical finished sessions in supervision and inbox attention while preserving cooling", async () => {
  const states: Record<string, EntityState> = {};
  for (let i = 0; i < 500; i++) {
    const id = `hist-${String(i).padStart(3, "0")}`;
    states[entityKey("session", id)] = {
      ...presentedEntity("session", id, "finished"),
      terminal: 1000 + i,
      terminalOrigin: "historical",
    };
  }
  states[entityKey("session", "live-work")] = presentedEntity(
    "session",
    "live-work",
    "working",
  );
  states[entityKey("session", "live-block")] = presentedEntity(
    "session",
    "live-block",
    "blocked",
  );
  const entities = createEntityStateStore({ read: () => states });
  const policy: MessagePolicy = {
    ...fixtureMessagePolicy,
    concurrency: 4,
    coolms: 100,
  };
  const requests: Extract<ClientFrame, { t: "request" }>[] = [];
  const time = manualClock();
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: policy });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = (frame) => {
    if (frame.t === "request" && frame.method === "session.messages") {
      requests.push(frame);
    }
  };
  connection.subscribe = () => {};
  connectRequests(connection.rpc);
  const owner = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
    clock: time.clock,
    entities: () => entities,
  });
  try {
    owner.attachServer("server");
    await flush();

    // Only live-work + live-block + top 4 historical finished sessions warm.
    assertEquals(
      owner.get({ sidecarId: "server", sessionID: "live-work" })?.state
        .temperature,
      "warm",
    );
    assertEquals(
      owner.get({ sidecarId: "server", sessionID: "live-block" })?.state
        .temperature,
      "warm",
    );
    assertEquals(
      owner.get({ sidecarId: "server", sessionID: "hist-499" })?.state
        .temperature,
      "warm",
    );
    assertEquals(
      owner.get({ sidecarId: "server", sessionID: "hist-496" })?.state
        .temperature,
      "warm",
    );
    assertEquals(
      owner.get({ sidecarId: "server", sessionID: "hist-495" }),
      undefined,
    );
    assertEquals(
      owner.get({ sidecarId: "server", sessionID: "hist-000" }),
      undefined,
    );

    // Live finish evicts oldest historical finished (hist-496) and cools it.
    const liveKey = entityKey("session", "live-fin");
    states[liveKey] = {
      ...presentedEntity("session", "live-fin", "finished"),
      terminal: 50,
      terminalOrigin: "live",
    };
    entities.observe([liveKey], "live");
    await flush();
    assertEquals(
      owner.get({ sidecarId: "server", sessionID: "live-fin" })?.state
        .temperature,
      "warm",
    );
    assertEquals(
      owner.get({ sidecarId: "server", sessionID: "hist-496" })?.state
        .temperature,
      "cold",
    );

    // 500 finished-only entries in inbox.snapshot.attention also stay bounded.
    owner.receive(
      "server",
      {
        t: "inbox.snapshot",
        generation: "g1",
        revision: 1,
        inbox: emptyInbox(
          Array.from({ length: 500 }, (_, i) => ({
            sessionID: `hist-${String(i).padStart(3, "0")}`,
            kinds: ["finished" as const],
          })),
        ),
      },
      true,
    );
    assertEquals(
      owner.get({ sidecarId: "server", sessionID: "hist-000" }),
      undefined,
    );
    assertEquals(
      owner.get({ sidecarId: "server", sessionID: "hist-495" }),
      undefined,
    );

    // Resolving a live working session cools it cleanly.
    const workKey = entityKey("session", "live-work");
    states[workKey] = presentedEntity("session", "live-work", "none");
    entities.observe([workKey], "live");
    await flush();
    assertEquals(
      owner.get({ sidecarId: "server", sessionID: "live-work" })?.state
        .temperature,
      "cold",
    );
  } finally {
    owner.stop();
    connection.rpc.close();
    entities.stop();
  }
});

Deno.test("shouldScheduleCacheSave and shouldFlushCacheNow cover trailing parts, clock mutations, and confirmed terminal cuts", () => {
  const committed = (id: string) => id !== "provisional";
  const assistant = (
    id: string,
    extra: Partial<AssistantMessage> = {},
  ): AssistantMessage => ({
    id,
    sessionID: "a",
    role: "assistant",
    agent: "build",
    model: { provider: "p", model: "m" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    interrupted: false,
    time: { created: 10 },
    parts: [],
    ...extra,
  });

  // Committed user prompt schedules save; inbox item does not.
  assertEquals(
    shouldScheduleCacheSave(
      { op: "message.upsert", message: msg("a", "u1", 1) },
      true,
      committed,
    ),
    true,
  );
  assertEquals(
    shouldScheduleCacheSave(
      {
        op: "message.upsert",
        message: { ...msg("a", "u2", 2), inbox: { delivery: "queue" } },
      },
      true,
      committed,
    ),
    false,
  );

  // Terminal context runStatus schedules AND immediately flushes.
  const ctxDone = {
    op: "message.upsert" as const,
    message: {
      id: "ctx-done",
      sessionID: "a",
      role: "context" as const,
      time: { created: 50 },
      parts: [],
      runStatus: { turnID: "u1", at: 50, state: "done" as const },
    },
  };
  assertEquals(shouldScheduleCacheSave(ctxDone, true, committed), true);
  assertEquals(shouldFlushCacheNow(ctxDone, committed), true);

  const ctxFailed = {
    op: "message.upsert" as const,
    message: {
      id: "ctx-fail",
      sessionID: "a",
      role: "context" as const,
      time: { created: 51 },
      parts: [],
      runStatus: {
        turnID: "u1",
        at: 51,
        state: "failed" as const,
        cause: "boom",
      },
    },
  };
  assertEquals(shouldScheduleCacheSave(ctxFailed, true, committed), true);
  assertEquals(shouldFlushCacheNow(ctxFailed, committed), true);

  // Assistant with runStatus done flushes; running assistant does not.
  const assistantDone = {
    op: "message.upsert" as const,
    message: assistant("a1", {
      time: { created: 10, completed: 20 },
      runStatus: { turnID: "u1", at: 20, state: "done" },
    }),
  };
  const assistantRunning = {
    op: "message.upsert" as const,
    message: assistant("a2", {
      runStatus: { turnID: "u1", at: 15, state: "running" },
    }),
  };
  assertEquals(shouldFlushCacheNow(assistantDone, committed), true);
  assertEquals(
    shouldScheduleCacheSave(assistantRunning, true, committed),
    false,
  );
  assertEquals(shouldFlushCacheNow(assistantRunning, committed), false);

  // Real session.error flushes; cleared-diagnostic session.error does not.
  assertEquals(
    shouldFlushCacheNow({ op: "session.error", error: "failed" }, committed),
    true,
  );
  assertEquals(shouldFlushCacheNow({ op: "session.error" }, committed), false);

  // Committed part.upsert / part.blocks / part.remove / message.clock schedule when unsaved.
  const partOps = [
    {
      op: "part.upsert" as const,
      messageID: "a1",
      part: {
        kind: "text" as const,
        id: "p1",
        synthetic: false,
        blocks: [{
          b: "paragraph" as const,
          inline: [{ i: "text" as const, text: "tail" }],
        }],
      },
    },
    {
      op: "part.blocks" as const,
      messageID: "a1",
      partID: "p1",
      from: 0,
      blocks: [],
      stream: {
        epoch: "e1",
        generation: 1,
        version: 1,
        mode: "appendable" as const,
      },
      baseVersion: 0,
    },
    { op: "part.remove" as const, messageID: "a1", partID: "p1" },
    { op: "message.clock" as const, messageID: "a1", lastOutput: 99 },
  ];
  for (const op of partOps) {
    assertEquals(shouldScheduleCacheSave(op, true, committed), true, op.op);
    assertEquals(shouldScheduleCacheSave(op, false, committed), false, op.op);
    assertEquals(shouldFlushCacheNow(op, committed), false, op.op);
  }
  assertEquals(
    shouldScheduleCacheSave(
      { ...partOps[0], messageID: "provisional" },
      true,
      committed,
    ),
    false,
  );
});

Deno.test("LocalCache persists trailing part.upsert and immediately flushes confirmed terminal cut with matching clock", async () => {
  const env = manualEnvironment();
  const f = fixture({
    policy: fixtureMessagePolicy,
    principal: "alice",
    environment: env,
  });
  try {
    const aTarget = { sidecarId: "server", sessionID: "a" };
    const bTarget = { sidecarId: "server", sessionID: "b" };
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/a" },
      sessions: [aTarget],
      selected: aTarget,
    });
    const req = f.requests.shift()!;
    const page = fixturePage("a", [msg("a", "u1", 1)], undefined, undefined, {
      epoch: "e1",
      seq: 1,
    });
    replyRequest(f.connection.rpc, req, page);
    await flush();

    // Switch to B so A is warm in the background.
    f.owner.setDemand({
      scope: { sidecarId: "server", directory: "/b" },
      sessions: [bTarget],
      selected: bTarget,
    });

    const assistantMsg: AssistantMessage = {
      id: "a1",
      sessionID: "a",
      role: "assistant",
      agent: "build",
      model: { provider: "p", model: "m" },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      time: { created: 10 },
      parts: [],
    };
    // Background session receives assistant upsert + streaming part.blocks + terminal context done.
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      clock: { epoch: "e1", seq: 2 },
      event: { op: "message.upsert", message: assistantMsg },
    }, true);
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      clock: { epoch: "e1", seq: 3 },
      event: {
        op: "part.upsert",
        messageID: "a1",
        part: {
          kind: "text",
          id: "a1-p1",
          synthetic: false,
          blocks: [{
            b: "paragraph",
            inline: [{ i: "text", text: "full bg answer" }],
          }],
        },
      },
    }, true);
    // Confirmed terminal cut flushes immediately (0ms debounce wait) with exact matching clock seq 4!
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      clock: { epoch: "e1", seq: 4 },
      event: {
        op: "message.upsert",
        message: {
          id: "ctx-done",
          sessionID: "a",
          role: "context",
          replyTo: "u1",
          time: { created: 20 },
          parts: [],
          runStatus: { turnID: "u1", at: 20, state: "done" },
        },
      },
    }, true);
    await flush();

    const afterTerminal = f.cache.transcript("a");
    assert(
      afterTerminal,
      "confirmed terminal cut must flush LocalCache immediately",
    );
    assertEquals(afterTerminal.resume?.position?.clock, {
      epoch: "e1",
      seq: 4,
    });
    assertEquals(afterTerminal.items.map((m) => m.id), [
      "u1",
      "a1",
      "ctx-done",
    ]);
    const savedA1 = afterTerminal.items.find((m) => m.id === "a1");
    assertEquals(savedA1?.parts.length, 1);

    // Trailing part.upsert after terminal cut schedules 500ms debounced save and persists seq 5!
    f.owner.receive("server", {
      t: "content",
      sessionID: "a",
      clock: { epoch: "e1", seq: 5 },
      event: {
        op: "part.upsert",
        messageID: "a1",
        part: {
          kind: "text",
          id: "a1-p2",
          synthetic: false,
          blocks: [{
            b: "paragraph",
            inline: [{ i: "text", text: "trailing part" }],
          }],
        },
      },
    }, true);
    await flush();
    // Not flushed yet before 500ms debounce.
    assertEquals(f.cache.transcript("a")?.resume?.position?.clock, {
      epoch: "e1",
      seq: 4,
    });
    env.advance(500);
    await flush();
    const afterTrailing = f.cache.transcript("a");
    assertEquals(afterTrailing?.resume?.position?.clock, {
      epoch: "e1",
      seq: 5,
    });
    const updatedA1 = afterTrailing?.items.find((m) => m.id === "a1");
    assertEquals(updatedA1?.parts.map((p) => p.id), ["a1-p1", "a1-p2"]);
  } finally {
    f.stop();
  }
});
