// SPDX-License-Identifier: LGPL-3.0-only
import {
  connectRequests,
  fixtureFailure,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";
import { assert, assertEquals, assertThrows } from "@std/assert";
import type { ClientFrame, ContentSession, Message } from "@otk/protocol";
import {
  createCurrentClient,
  createNavigation,
  createSession,
  createState,
  loadHistory,
  type Selection,
  SidecarConnection,
} from "@otk/client";

function fixture() {
  const frames: Extract<ClientFrame, { t: "request" }>[] = [];
  const subscriptions: [string, boolean][] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  connection.send = (frame) => {
    if (frame.t === "request") frames.push(frame);
  };
  connectRequests(connection.rpc);
  connection.supports = () => false;
  connection.subscribe = (id, enabled) => {
    subscriptions.push([id, enabled]);
  };
  const answer = (method: string, result: unknown) => {
    const sessionID =
      method === "session.messages" && result && typeof result === "object"
        ? Reflect.get(result, "sessionID")
        : undefined;
    const at = frames.findIndex((frame) =>
      frame.method === method &&
      (sessionID === undefined ||
        Reflect.get(frame.params as object, "sessionID") === sessionID)
    );
    assert(at >= 0, method);
    const frame = frames.splice(at, 1)[0];
    replyRequest(connection.rpc, frame, result);
  };
  const session = createSession(() => connection, () => undefined);
  return { connection, session, answer, frames, subscriptions };
}
const info = (id: string): ContentSession => ({
  id,
  title: id,
  directory: "/project",
  projectID: "p",
  archived: false,
  time: { created: 1, updated: 2 },
});
const message = (id: string): Message => ({
  id,
  sessionID: "s",
  role: "user",
  time: { created: 1 },
  parts: [],
});
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

Deno.test("plain session replays buffered ops, refetches resync and releases selection without optional RPCs", async () => {
  const { connection, session, answer, subscriptions } = fixture();
  let changes = 0;
  const unsubscribe = session.subscribe(() => changes++);
  try {
    session.open({ sidecarId: "core", sessionID: "s" });
    session.receive("other", {
      t: "content",
      sessionID: "s",
      event: { op: "message.upsert", message: message("ignored") },
    });
    session.receive("core", {
      t: "content",
      sessionID: "s",
      clock: { epoch: "fixture", seq: 1 },
      event: { op: "message.upsert", message: message("live") },
    });
    answer(
      "session.messages",
      fixturePage("s", [message("snapshot")], undefined, info("s")),
    );
    await settle();
    assertEquals(session.state.content.messages.map((m) => m.id), [
      "live",
      "snapshot",
    ]);
    assertEquals(session.state.loading, false);
    assertEquals(session.state.exhausted, true);
    session.receive("core", {
      t: "transcript.invalidated",
      version: { generation: 1, revision: 0 },
    });
    answer("session.messages", {
      ...fixturePage("s", [], undefined, info("s")),
      version: { generation: 1, revision: 0 },
    });
    await settle();
    assertEquals(session.state.content.messages, []);
    assert(changes >= 4);
    unsubscribe();
    const before = changes;
    session.stop();
    assertEquals(changes, before);
    assertEquals(subscriptions, [["s", true], ["s", false]]);
  } finally {
    session.stop();
    connection.stop();
  }
});

Deno.test("plain session generations isolate warm loads and paging deduplicates older messages", async () => {
  const { connection, session, answer, subscriptions } = fixture();
  try {
    session.open({ sidecarId: "core", sessionID: "old" });
    session.open({ sidecarId: "core", sessionID: "s" });
    answer(
      "session.messages",
      fixturePage("old", [message("obsolete")], undefined, info("old")),
    );
    const page = Array.from({ length: 100 }, (_, n) => message(String(n)));
    answer("session.messages", fixturePage("s", page, undefined, info("s")));
    await settle();
    assertEquals(session.state.info?.id, "s");
    assertEquals(session.state.exhausted, false);
    const older = session.older();
    assertEquals(session.state.paging, true);
    answer(
      "session.messages",
      fixturePage(
        "s",
        [{ ...message("older"), time: { created: 0 } }, message("90")],
        undefined,
        info("s"),
      ),
    );
    await older;
    assertEquals(session.state.content.messages.length, 11);
    assertEquals(session.state.content.messages[0].id, "older");
    assertEquals(session.state.exhausted, true);
    assertEquals(session.state.paging, false);
    assertEquals(subscriptions, [["old", true], ["s", true]]);
    assertEquals(
      session.transcripts.get({ sidecarId: "core", sessionID: "old" })?.state
        .messageIDs,
      ["obsolete"],
    );
  } finally {
    session.stop();
    connection.stop();
  }
});

Deno.test("selected catalog discovery yields to the first body attempt and never outlives a retired waiting selection", async () => {
  const { connection, session, answer, frames } = fixture();
  connection.supports = (name) => name === "models";
  try {
    session.open({ sidecarId: "core", sessionID: "old" });
    await settle();
    assertEquals(frames.filter((frame) => frame.method === "models.list"), []);
    session.open({ sidecarId: "core", sessionID: "new" });
    answer("session.messages", fixturePage("old", [], undefined, info("old")));
    await settle();
    assertEquals(frames.filter((frame) => frame.method === "models.list"), []);
    answer("session.messages", fixturePage("new", [], undefined, info("new")));
    await settle();
    const catalogs = frames.filter((frame) => frame.method === "models.list");
    assertEquals(catalogs.length, 1);
    assertEquals(Reflect.get(catalogs[0].params as object, "sessionID"), "new");
    answer("models.list", { providers: [], defaultState: "unknown" });
    await session.models?.settle();
  } finally {
    session.stop();
    connection.stop();
  }
});

Deno.test("catalog discovery remains available after a failed initial body attempt", async () => {
  const { connection, session, answer, frames } = fixture();
  connection.supports = (name) => name === "models";
  try {
    session.open({ sidecarId: "core", sessionID: "s" });
    await settle();
    const request = frames.splice(
      frames.findIndex((frame) => frame.method === "session.messages"),
      1,
    )[0];
    replyRequest(connection.rpc, request, undefined, fixtureFailure("fixture"));
    await settle();
    assertEquals(session.state.loading, false);
    assert(frames.some((frame) => frame.method === "models.list"));
    answer("models.list", { providers: [], defaultState: "unknown" });
    await session.models?.settle();
    assertEquals(session.models?.state.value, {
      providers: [],
      defaultState: "unknown",
    });
  } finally {
    session.stop();
    connection.stop();
  }
});

Deno.test("session catalog is optional, nonblocking and generation-bound across selection and reconnect", async () => {
  const { connection, session, answer, frames } = fixture();
  const old = {
    providers: [],
    defaultState: "configured" as const,
    default: { provider: "old", model: "old" },
  };
  const fresh = {
    providers: [],
    defaultState: "configured" as const,
    default: { provider: "new", model: "new" },
  };
  connection.supports = (name) => name === "models";
  try {
    session.open({ sidecarId: "core", sessionID: "old" });
    answer("session.messages", fixturePage("old", [], undefined, info("old")));
    await settle();
    session.open({ sidecarId: "core", sessionID: "new" });
    answer("session.messages", fixturePage("new", [], undefined, info("new")));
    await settle();
    assertEquals(
      session.state.loading,
      false,
      "Catalog cannot hold the transcript",
    );
    answer("models.list", old);
    await settle();
    assertEquals(session.models?.state.value, undefined);
    answer("models.list", fresh);
    await session.models?.settle();
    assertEquals(session.models?.state.value, fresh);
    session.receive("core", {
      t: "transcript.invalidated",
      version: { generation: 1, revision: 0 },
    });
    session.receive("core", { t: "bootstrap.complete" });
    assertEquals(
      session.models?.state.value,
      fresh,
      "A refresh retains last good metadata",
    );
    await Promise.resolve();
    answer("session.messages", {
      ...fixturePage("new", [], undefined, info("new")),
      version: { generation: 1, revision: 0 },
    });
    await settle();
    answer("models.list", old);
    await session.models?.settle();
    assertEquals(session.models?.state.value, old);
    session.receive("core", {
      t: "transcript.invalidated",
      version: { generation: 2, revision: 0 },
    });
    session.receive("core", { t: "bootstrap.complete" });
    await Promise.resolve();
    answer(
      "session.messages",
      {
        ...fixturePage(
          "new",
          [message("still available")],
          undefined,
          info("new"),
        ),
        version: { generation: 2, revision: 0 },
      },
    );
    await settle();
    const failed = frames.splice(
      frames.findIndex((f) => f.method === "models.list"),
      1,
    )[0];
    replyRequest(connection.rpc, failed, undefined, fixtureFailure("backend"));
    await session.models?.settle();
    assertEquals(session.models?.state.value, old);
    assertEquals(
      session.models?.state.tag === "failed" &&
        session.models.state.cause.failure?.reason,
      "OTK has no further details",
    );
    await settle();
    assertEquals(session.state.error, undefined);
    assertEquals(session.state.content.messages[0].id, "still available");
    connection.supports = () => false;
    session.open({ sidecarId: "core", sessionID: "unsupported" });
    answer(
      "session.messages",
      fixturePage("unsupported", [], undefined, info("unsupported")),
    );
    await settle();
    assertEquals(session.models?.state.value, undefined);
    assertEquals(session.state.loading, false);
  } finally {
    session.stop();
    connection.stop();
  }
});

Deno.test("current RPC context follows selection and history retains partial results and attachment owners", async () => {
  const one = fixture(), two = fixture();
  let selection: Selection | undefined;
  const current = createCurrentClient(
    () => selection,
    (id) => id === "one" ? one.connection : two.connection,
  );
  try {
    assertThrows(() => current.context(), Error, "No session selected");
    selection = { sidecarId: "one", sessionID: "s1" };
    const first = current.call("session.get", {});
    assertEquals(one.frames[0].params, { sessionID: "s1" });
    one.answer("session.get", info("s1"));
    await first;
    selection = { sidecarId: "two", sessionID: "s2" };
    const second = current.call("session.get", {});
    assertEquals(two.frames[0].params, { sessionID: "s2" });
    two.answer("session.get", info("s2"));
    await second;
    const history = loadHistory([{ id: "one", connection: one.connection }, {
      id: "two",
      connection: two.connection,
    }]);
    one.answer("history.list", [{
      input: "file",
      mode: "normal",
      time: 2,
      parts: [{
        kind: "file",
        source: "history",
        name: "a",
        mime: "text/plain",
        size: 1,
        messageID: "m",
        partID: "p",
      }],
    }]);
    const unavailable = two.frames.find((frame) =>
      frame.method === "history.list"
    );
    assert(unavailable);
    replyRequest(
      two.connection.rpc,
      unavailable,
      undefined,
      fixtureFailure("native.rejected"),
    );
    two.connection.rpc.close();
    assertEquals((await history)[0].parts[0], {
      kind: "file",
      source: "history",
      name: "a",
      mime: "text/plain",
      size: 1,
      messageID: "m",
      partID: "p",
      sidecarID: "one",
    });
  } finally {
    one.connection.stop();
    two.connection.stop();
  }
});

Deno.test("plain navigation restores cancelled traversal and then applies a queued intent", () => {
  const location = { hash: "#one", pathname: "/", search: "" };
  let state: unknown = null, listener: (() => void) | undefined;
  const entries: { hash: string; state: unknown }[] = [{ hash: "#one", state }];
  let at = 0, pending: number | undefined, accept = true;
  const applied: string[] = [];
  const history = {
    get state() {
      return state;
    },
    replaceState(value: unknown) {
      state = value;
      entries[at].state = value;
    },
    pushState(value: unknown, _unused: string, url?: string | URL | null) {
      state = value;
      location.hash = String(url).slice(1);
      entries.splice(++at, entries.length, { hash: location.hash, state });
    },
    go(delta: number) {
      pending = delta;
    },
  };
  const navigation = createNavigation({
    accept: () => accept,
    apply: (hash) => applied.push(hash),
    intent() {},
  }, {
    history,
    location,
    listen(changed) {
      listener = changed;
      return () => {
        listener = undefined;
      };
    },
  });
  const traverse = (delta: number) => {
    at += delta;
    ({ hash: location.hash, state } = entries[at]);
    listener?.();
  };
  navigation.start();
  navigation.open("#two");
  accept = false;
  traverse(-1);
  assertEquals(pending, 1);
  assertEquals(applied, ["#one", "#two"]);
  assertEquals(navigation.open("#three"), false);
  accept = true;
  traverse(pending!);
  assertEquals(applied, ["#one", "#two", "#three"]);
  navigation.stop();
  assertEquals(listener, undefined);
  assertEquals(navigation.open("#four"), false);
});

Deno.test("plain state reconciliation preserves the target and notifies only subscribed owners", () => {
  const store = createState({ entries: { old: 1 } as Record<string, number> });
  const target = store.state.entries;
  let calls = 0;
  const stop = store.subscribe(() => calls++);
  store.update((state) => store.reconcile(state.entries, { current: 2 }));
  assertEquals(store.state.entries, { current: 2 });
  assert(store.state.entries === target);
  assertEquals(calls, 1);
  stop();
  store.update((state) => {
    state.entries.next = 3;
  });
  assertEquals(calls, 1);
});
