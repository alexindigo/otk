// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  ContentSession,
  HarnessRoster,
  IndexEntry,
  Message,
  ServerFrame,
} from "@otk/protocol";
import type { SidecarConnection } from "../connection.ts";
import { createIndex } from "../index.ts";
import {
  createMemoryCacheStorage,
  LocalCache,
  type LocalCacheStorage,
} from "../local-cache.ts";
import { RequestLifetimes } from "../request-lifetime.ts";
import { createServerResources } from "../server-resources.ts";
import {
  createSessionFacts,
  deliveredSession,
  indexedSession,
  isSessionRecord,
  listedSession,
  mergeSessionRecord,
  sameSessionRecord,
  sessionRecord,
} from "../session-facts.ts";
import type { ClientSidecars, SidecarState } from "../sidecars.ts";
import { createState } from "../state.ts";
import { fixturePage } from "../../../tests/support/message-pages.ts";

const ID = "tstv1-active";
const session: ContentSession = {
  id: ID,
  owner: "ctr-1",
  directory: "/alpha",
  projectID: "p",
  title: "A readable title",
  archived: false,
  time: { created: 1, updated: 2 },
};
const record = sessionRecord(session);
/** The same record as browser storage returns it. */
const stored = JSON.parse(JSON.stringify(record));
const message = (id: string, text = id): Message => ({
  id,
  sessionID: ID,
  role: "user",
  time: { created: 1 },
  parts: [{
    id: `${id}-p`,
    kind: "text",
    synthetic: false,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text }] }],
  }],
});
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
function principals(name = "alice") {
  let value: string | null = name;
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => void (value = next),
  };
}

Deno.test("each source contributes its own fields and drops none it does not mention", () => {
  const listed = listedSession({
    id: ID,
    directory: "/alpha",
    title: "Renamed",
    timeCreated: 1,
  });
  const merged = mergeSessionRecord(record, listed);
  assertEquals(merged.title, "Renamed");
  assertEquals(merged.owner, "ctr-1");
  assertEquals(merged.projectID, "p");
  assertEquals(merged.time, { created: 1, updated: 2 });
  assertEquals(mergeSessionRecord(undefined, record), record);
  assertEquals(
    sameSessionRecord(record, { ...record, time: { created: 1, updated: 99 } }),
    true,
  );
  assertEquals(sameSessionRecord(record, merged), false);
  const deleted = { ...record, deleted: true };
  assertEquals(sameSessionRecord(record, deleted), false);
  // A list row says nothing about it; a page of its messages does.
  assertEquals(mergeSessionRecord(deleted, listed).deleted, true);
  assertEquals(mergeSessionRecord(deleted, record).deleted, false);
  assertEquals(isSessionRecord({ id: ID, title: "x" }), false);
  assertEquals(isSessionRecord(record), true);
});

Deno.test("a session record is read from message pages, never from other results", () => {
  const page = { ...fixturePage(ID, [], undefined, session) };
  const chunk = (data: unknown) =>
    ({ t: "load.chunk", data }) as unknown as ServerFrame;
  const result = (result: unknown) =>
    ({
      t: "request.result",
      outcome: { ok: true, result },
    }) as unknown as ServerFrame;
  assertEquals(
    deliveredSession(chunk({ kind: "message-page", page })),
    record,
  );
  assertEquals(
    deliveredSession(chunk({ kind: "session-metadata", session })),
    record,
  );
  assertEquals(deliveredSession(result(page)), record);
  for (
    const other of [
      chunk({ kind: "message-page", page: null }),
      chunk({ kind: "session-list", items: [] }),
      result(null),
      result({ session }),
      result({ sessionID: "another", session }),
      { t: "ping" } as ServerFrame,
    ]
  ) assertEquals(deliveredSession(other), undefined);
});

Deno.test("facts publish only real changes, and a saved record never beats a live one", () => {
  const facts = createSessionFacts();
  assertEquals(facts.learn("local", [record], "saved"), [record]);
  assertEquals(facts.learn("local", [record], "live"), []);
  const renamed = { ...record, title: "Live title" };
  assertEquals(facts.learn("local", [renamed], "live"), [renamed]);
  assertEquals(facts.learn("local", [record], "saved"), []);
  assertEquals(facts.get("local", ID)?.title, "Live title");
  // A saved transcript is as old as its messages, whichever loads first.
  const old = { ...record, title: "Title at that time" };
  facts.learn("other-server", [old], "transcript");
  facts.learn("other-server", [record], "saved");
  facts.learn("other-server", [old], "transcript");
  assertEquals(facts.get("other-server", ID)?.title, record.title);
  assertEquals(facts.get("other", ID), undefined);
  facts.forget("local", ID);
  assertEquals(facts.get("local", ID), undefined);
  facts.learn("local", [record], "live");
  facts.clear("local");
  assertEquals(facts.get("local", ID), undefined);
});

Deno.test("evicting messages keeps every session record, with no limit on their number", async () => {
  const options = {
    storage: createMemoryCacheStorage(),
    principalStore: principals(),
    maxTranscriptSessions: 2,
  };
  const cache = new LocalCache("http://example.test", options);
  const records = Array.from({ length: 300 }, (_, i) => ({
    ...record,
    id: `s${i}`,
    title: `Session ${i}`,
  }));
  await cache.saveSessions(records);
  for (let i = 0; i < 6; i++) {
    await cache.saveTranscript(`s${i}`, [message(`m${i}`)]);
  }
  const reloaded = new LocalCache("http://example.test", options);
  assertEquals(await reloaded.loadTranscript("s0"), undefined);
  assertEquals((await reloaded.loadSession("s0"))?.title, "Session 0");
  assertEquals((await reloaded.loadSessions()).length, 300);
  // Dropping a transcript is not dropping the session either.
  await reloaded.deleteTranscript("s5");
  assertEquals((await reloaded.loadSession("s5"))?.title, "Session 5");
  await reloaded.deleteSession("s5");
  assertEquals(await reloaded.loadSession("s5"), undefined);
  assertEquals((await reloaded.loadSessions()).length, 299);
});

Deno.test("session records stay within their principal", async () => {
  const storage = createMemoryCacheStorage();
  const cache = new LocalCache("http://example.test", {
    storage,
    principalStore: principals(),
  });
  await cache.saveSessions([record]);
  cache.setPrincipal("bob");
  assertEquals(await cache.loadSession(ID), undefined);
  assertEquals(await cache.loadSessions(), []);
  cache.setPrincipal("alice");
  assertEquals(await cache.loadSessions(), [stored]);
});

Deno.test("when the browser is out of space, the oldest messages make room for session records", async () => {
  const inner = createMemoryCacheStorage();
  let full = false;
  const storage: LocalCacheStorage = {
    ...inner,
    putSessions: (origin, principal, records) =>
      full
        ? Promise.resolve(false)
        : inner.putSessions!(origin, principal, records),
    del: (store, key) => {
      full = false;
      return inner.del(store, key);
    },
  };
  let now = 0;
  const cache = new LocalCache("http://example.test", {
    storage,
    principalStore: principals(),
    now: () => ++now,
  });
  for (const id of ["old", "older-half", "newer", "newest"]) {
    await cache.saveTranscript(id, [message(id)]);
  }
  full = true;
  await cache.saveSessions([record]);
  assertEquals(await cache.loadSession(ID), stored);
  assertEquals(
    (await inner.listTranscriptMeta("http://example.test", "alice"))
      .map(({ key }) => key),
    ["newer", "newest"],
  );
});

/** Two agent services, so a session without a known owner has none. */
function server(storage: LocalCacheStorage) {
  const roster: HarnessRoster = {
    default: "host",
    instances: ["host", "ctr-1"].map((id) => ({
      id,
      kind: "test",
      version: "1",
      label: id,
      status: "connected" as const,
      capabilities: id === "host" ? [] : ["prompt", "models"],
    })),
  };
  const store = createState({
    list: [{
      id: "local",
      baseUrl: "",
      label: "Local",
      status: "connecting",
      harness: "connecting",
      capabilities: [],
      connectionVersion: 0,
    } as SidecarState],
  });
  const connection = {
    base: new URL("http://example.test/"),
    viewEpoch: 1,
    hydrationSettings: { recentSessionsPerProject: 10, tasksPageSize: 50 },
    attention: new RequestLifetimes(),
    requests: { clientID: "c" },
    rpc: {
      call: () => new Promise(() => {}),
      intent: () => ({ clientID: "c", key: "k" }),
      ownsFailure: () => false,
    },
    view() {},
    send() {},
  } as unknown as SidecarConnection;
  let receive!: (id: string, frame: ServerFrame) => boolean | void;
  const principalStore = principals();
  const resources = createServerResources({
    index: createIndex(),
    localCacheOptions: () => ({ storage, principalStore }),
    sidecars: (onFrame) => {
      receive = onFrame;
      return {
        state: store.state,
        subscribe: store.subscribe,
        connection: () => connection,
        start() {},
        stop() {},
        add: () => Promise.resolve("local"),
        remove() {},
      } as unknown as ClientSidecars;
    },
  });
  return {
    resources,
    receive: (frame: unknown) => receive("local", frame as ServerFrame),
    /** Transport is up; the view's index has not arrived. */
    welcome(principal = "alice") {
      store.update((draft) => {
        draft.list[0].roster = roster;
        draft.list[0].attaching = true;
      });
      receive("local", {
        t: "welcome",
        requests: { principal, window: { id: "w" } },
        roster,
      } as unknown as ServerFrame);
    },
  };
}

Deno.test("a page load knows its session's title, owner and capabilities although its messages were evicted", async () => {
  const storage = createMemoryCacheStorage();
  const earlier = new LocalCache("http://example.test", {
    storage,
    principalStore: principals(),
  });
  await earlier.saveSessions([record]);
  await earlier.saveRoster({ projects: [], summaries: {} });
  const page = server(storage);
  try {
    await flush();
    assertEquals(page.resources.sessionTitle!("local", ID), session.title);
    page.welcome();
    // No index frame has been delivered.
    assertEquals(page.resources.linked("local", ID), true);
    assertEquals(page.resources.declares("local", "prompt", ID), true);
    assertEquals(page.resources.advertised("local", "models", ID), true);
    assertEquals(page.resources.linked("local", "tstv1-unknown"), false);
    // What loads now is still current when the view settles.
    assertEquals(page.resources.connectionKey("local"), 1);
    // Server-wide readiness still waits for the view.
    assertEquals(page.resources.linked("local"), false);
  } finally {
    page.resources.stop();
  }
});

Deno.test("the first message page makes a new session usable and is remembered for the next load", async () => {
  const storage = createMemoryCacheStorage();
  const page = server(storage);
  try {
    page.welcome();
    assertEquals(page.resources.declares("local", "prompt", ID), false);
    assertEquals(page.resources.sessionTitle!("local", ID), undefined);
    page.receive({
      t: "load.chunk",
      data: {
        kind: "message-page",
        page: fixturePage(ID, [], undefined, session),
      },
    });
    assertEquals(page.resources.declares("local", "prompt", ID), true);
    assertEquals(page.resources.linked("local", ID), true);
    assertEquals(page.resources.sessionTitle!("local", ID), session.title);
    await flush();
    const next = new LocalCache("http://example.test", {
      storage,
      principalStore: principals(),
    });
    assertEquals(await next.loadSession(ID), stored);
  } finally {
    page.resources.stop();
  }
});

Deno.test("the index names a session first, and only its deletion forgets the record", async () => {
  const storage = createMemoryCacheStorage();
  const page = server(storage);
  const saved = async () => {
    await flush();
    return (await new LocalCache("http://example.test", {
      storage,
      principalStore: principals(),
    }).loadSessions()).map(({ title }) => title);
  };
  try {
    page.welcome();
    const entry = {
      ...session,
      title: "Indexed title",
      timeCreated: 1,
      timeUpdated: 2,
      status: "idle",
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
      digest: { state: "ready", revision: 0, turns: {} },
    } as unknown as IndexEntry;
    assertEquals(indexedSession(entry).title, "Indexed title");
    page.receive({ t: "index.snapshot", rev: 0, entries: [entry] });
    assertEquals(page.resources.sessionTitle!("local", ID), "Indexed title");
    assertEquals(await saved(), ["Indexed title"]);
    // Leaving the view keeps the name and the owner.
    page.receive({
      t: "index.patch",
      from: 0,
      rev: 1,
      ops: [{ op: "evict", id: ID }],
    });
    assertEquals(page.resources.entry("local", ID), undefined);
    assertEquals(page.resources.sessionTitle!("local", ID), "Indexed title");
    assertEquals(page.resources.declares("local", "prompt", ID), true);
    assertEquals(await saved(), ["Indexed title"]);
    // A tombstone is remembered, so the next load does not read the session.
    const rev = page.resources.indexChanges("local")!.revision;
    page.receive({
      t: "index.patch",
      from: rev,
      rev: rev + 1,
      ops: [{
        op: "upsert",
        entry: { ...entry, deleted: { at: 3, how: "provider" } },
      }],
    });
    assertEquals(page.resources.sessionRecord!("local", ID)?.deleted, true);
    assertEquals(await saved(), ["Indexed title"]);
    page.receive({
      t: "index.patch",
      from: rev + 1,
      rev: rev + 2,
      ops: [{ op: "remove", id: ID }],
    });
    assertEquals(page.resources.sessionTitle!("local", ID), undefined);
    assertEquals(await saved(), []);
  } finally {
    page.resources.stop();
  }
});

Deno.test("another principal sees none of the known sessions", async () => {
  const storage = createMemoryCacheStorage();
  const page = server(storage);
  try {
    page.welcome();
    page.receive({
      t: "load.chunk",
      data: {
        kind: "message-page",
        page: fixturePage(ID, [], undefined, session),
      },
    });
    await flush();
    page.welcome("bob");
    await flush();
    assertEquals(page.resources.sessionTitle!("local", ID), undefined);
    assertEquals(page.resources.declares("local", "prompt", ID), false);
    page.welcome("alice");
    await flush();
    assertEquals(page.resources.sessionTitle!("local", ID), session.title);
    assertEquals(page.resources.declares("local", "prompt", ID), true);
  } finally {
    page.resources.stop();
  }
});
