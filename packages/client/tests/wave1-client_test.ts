// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  createAttentionProjection,
  createCurrentClient,
  createEntityStateStore,
  createIndex,
  createServerResources,
  createSessionActions,
  emptyContent,
  NotificationTriggers,
  presentedOnScreen,
  requestVisible,
  SidecarConnection,
} from "@otk/client";
import type { EntityState, FormRequest, IndexEntry } from "@otk/protocol";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { connectRequests } from "../../../tests/support/request-wire.ts";

const makeEntry = (
  id: string,
  parentID?: string,
): IndexEntry => ({
  id,
  parentID,
  title: id,
  directory: "/repo",
  projectID: "p",
  timeCreated: 1,
  timeUpdated: 1,
  archived: false,
  status: "idle",
  digest: { state: "digesting", revision: 0, turns: {} },
  attention: {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  },
});

const makeEntity = (
  id: string,
  evidence?: EntityState["evidence"],
): EntityState => ({
  kind: "session",
  id,
  state: evidence?.permissions || evidence?.questions || evidence?.forms
    ? "blocked"
    : "none",
  previous: "none",
  counts: {
    blocked: evidence?.permissions || evidence?.questions || evidence?.forms
      ? 1
      : 0,
    working: 0,
    finished: 0,
    unseen: 0,
  },
  evidence,
});

Deno.test("entry-observations never fabricates fresh: true without evidence.requests and projects forms", () => {
  const index = createIndex();
  const entities: Record<string, EntityState> = {};
  const projection = createAttentionProjection({
    entry: (id) => index.get("s", id),
    ids: () => index.ids("s"),
    entity: (id) => entities[id],
  });
  index.receive("s", {
    t: "index.snapshot",
    rev: 0,
    entries: [makeEntry("r")],
  });
  entities.r = makeEntity("r", {
    work: false,
    permissions: 0,
    questions: 0,
    descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
  });
  projection.update(["r"], true);
  const partial = projection.get("r")?.activity;
  assertEquals(partial?.permissions, { keys: [], fresh: false });
  assertEquals(partial?.questions, { keys: [], fresh: false });
  assertEquals(partial?.forms, { keys: [], fresh: false });
  assertEquals(partial?.inputs, { keys: [], fresh: false });

  entities.r = makeEntity("r", {
    work: false,
    permissions: 1,
    questions: 1,
    forms: 1,
    descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    requests: {
      permissions: [{ id: "p1" }],
      questions: [{ id: "q1" }],
      forms: [{ id: "f1" }],
    },
  });
  projection.update(["r"]);
  const full = projection.get("r")?.activity;
  assertEquals(full?.permissions, { keys: ["p1"], fresh: true });
  assertEquals(full?.questions, { keys: ["q1"], fresh: true });
  assertEquals(full?.forms, { keys: ["f1"], fresh: true });
  assertEquals(full?.inputs, { keys: ["q1", "f1"], fresh: true });
  projection.stop();
});

Deno.test("requestVisible gates permission, question and form uniformly with stale fence", () => {
  const entities: Record<string, EntityState> = {
    "session:s": makeEntity("s", {
      work: false,
      permissions: 1,
      questions: 1,
      forms: 1,
      descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
      requests: {
        permissions: [{ id: "p1" }],
        questions: [{ id: "q1" }],
        forms: [{ id: "f1" }],
      },
    }),
  };
  const store = createEntityStateStore({ read: () => entities });
  store.observe(["session:s"], "live");
  assertEquals(requestVisible(store, "permission", "s", "p1"), true);
  assertEquals(requestVisible(store, "question", "s", "q1"), true);
  assertEquals(requestVisible(store, "form", "s", "f1"), true);
  assertEquals(requestVisible(store, "form", "s", "missing"), false);
  // Question and form evidence stay separate kinds: an ID published only as a
  // question (unsplit activity.inputs) never admits a form dock.
  entities["session:legacy"] = makeEntity("legacy", {
    work: false,
    permissions: 0,
    questions: 1,
    descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    requests: {
      permissions: [],
      questions: [{ id: "review-form" }],
    },
  });
  store.observe(["session:legacy"], "live");
  assertEquals(requestVisible(store, "form", "legacy", "review-form"), false);
  assertEquals(
    requestVisible(store, "question", "legacy", "review-form"),
    true,
  );
  assertEquals(requestVisible(store, "form", "legacy", "other-form"), false);
  store.stale(true);
  assertEquals(requestVisible(store, "permission", "s", "p1"), false);
  assertEquals(requestVisible(store, "question", "s", "q1"), false);
  assertEquals(requestVisible(store, "form", "s", "f1"), false);
  assertEquals(
    requestVisible(store, "form", "s", "f1", "cached-draft"),
    true,
  );
  store.stop();
});

Deno.test("NotificationTriggers holds per-request queues across permission, question and form", () => {
  const emitted: { id: string; kind: string; dismissalKey?: string }[] = [];
  const retracted: string[] = [];
  const triggers = new NotificationTriggers(
    (note) =>
      emitted.push({
        id: note.id,
        kind: note.kind,
        dismissalKey: note.dismissalKey,
      }),
    (id) => retracted.push(id),
  );
  const entry = makeEntry("s");
  let rev = 0;
  const push = (
    permissions: string[],
    questions: string[],
    forms: string[],
  ) => {
    triggers.entriesChanged("srv", {
      generation: "g",
      revision: ++rev,
      baseline: rev === 1,
      changes: [{
        id: "s",
        after: entry,
        entity: makeEntity("s", {
          work: false,
          // Deliberately mismatched stale scalar counts prove IDs win.
          permissions: 99,
          questions: 99,
          forms: 99,
          descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
          requests: {
            permissions: permissions.map((id) => ({ id })),
            questions: questions.map((id) => ({ id })),
            ...(forms.length ? { forms: forms.map((id) => ({ id })) } : {}),
          },
        }),
      }],
    });
  };
  push([], [], []);
  push([], ["shared"], []);
  push([], ["shared", "q2"], []);
  push([], ["q2"], ["shared"]);
  push(["p1"], [], []);
  push([], [], []);
  assertEquals(
    emitted.map((item) => item.dismissalKey),
    ["question/shared", "question/q2", "form/shared", "permission/p1"],
  );
  assertEquals(retracted, ["srv/s"]);
  triggers.stop();
});

Deno.test("presentedOnScreen matches form notes for viewed session and descendants", () => {
  const lookup = (_sidecar: string, id: string) =>
    id === "child" ? { parentID: "parent" } : undefined;
  assertEquals(
    presentedOnScreen(
      { kind: "form", sessionRef: { sidecar: "s", session: "child" } },
      {
        focused: true,
        visible: true,
        open: undefined,
        requests: { sidecar: "s", session: "parent" },
        lookup,
      },
    ),
    true,
  );
  assertEquals(
    presentedOnScreen(
      { kind: "form", sessionRef: { sidecar: "s", session: "other" } },
      {
        focused: true,
        visible: true,
        open: { sidecar: "s", session: "parent" },
        requests: { sidecar: "s", session: "parent" },
        lookup,
      },
    ),
    false,
  );
});

Deno.test("SessionActions.form dispatches form.reply and form.cancel with intent and act acknowledgement", async () => {
  const calls: { method: string; params: unknown; hasIntent: boolean }[] = [];
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = () => {};
  connection.subscribe = () => {};
  connectRequests(connection.rpc);
  const originalCall = connection.rpc.call.bind(connection.rpc);
  connection.rpc.call = ((
    method: string,
    params: unknown,
    options?: { intent?: unknown },
  ) => {
    calls.push({ method, params, hasIntent: !!options?.intent });
    if (method === "projects.visit" || method === "sessions.seen") {
      return Promise.resolve(null);
    }
    if (method === "form.reply" || method === "form.cancel") {
      return Promise.resolve(null);
    }
    return originalCall(method as never, params as never, options as never);
  }) as typeof connection.rpc.call;
  const index = createIndex();
  index.receive("local", {
    t: "index.snapshot",
    rev: 0,
    entries: [makeEntry("parent"), makeEntry("child", "parent")],
  });
  const resources = createServerResources({
    index,
    sidecars: () => ({
      state: {
        list: [{
          id: "local",
          baseUrl: "",
          label: "local",
          status: "connected",
          harness: "connected",
          capabilities: ["forms"],
          connectionVersion: 1,
        }],
      },
      subscribe: () => () => {},
      connection: () => connection,
      start() {},
      stop() {},
      add: () => Promise.resolve("local"),
      remove() {},
    }),
  });
  const session = {
    state: {
      selection: { sidecarId: "local", sessionID: "parent" },
      content: emptyContent(),
      loading: false,
      paging: false,
      exhausted: false,
    },
    onToolCompleted: () => () => {},
  } as unknown as Parameters<typeof createSessionActions>[0]["session"];
  const actions = createSessionActions({
    resources,
    session,
    current: createCurrentClient(
      () => session.state.selection,
      () => connection,
    ),
  });
  const form: FormRequest = {
    id: "f-reply",
    owner: { kind: "session", sessionID: "child" },
    directory: "/repo",
    title: "Confirm",
    fields: [],
  };
  const cancelForm: FormRequest = { ...form, id: "f-cancel" };
  try {
    connection.attention.receive({ op: "form.upsert", request: form });
    connection.attention.receive({ op: "form.upsert", request: cancelForm });
    await actions.form({
      requestID: form.id,
      answer: { ok: true },
      sidecarId: "local",
      sessionID: "parent",
    });
    await actions.form({
      requestID: cancelForm.id,
      message: "Later",
      sidecarId: "local",
      sessionID: "parent",
    });
    const reply = calls.find((c) => c.method === "form.reply");
    const cancel = calls.find((c) => c.method === "form.cancel");
    assert(reply?.hasIntent);
    assertEquals(reply.params, { requestID: "f-reply", answer: { ok: true } });
    assert(cancel?.hasIntent);
    assertEquals(cancel.params, { requestID: "f-cancel", message: "Later" });
    assert(calls.some((c) => c.method === "projects.visit"));
    assertEquals(
      connection.attention.get("form", "f-reply")?.state,
      "settled-locally",
    );
    assertEquals(
      connection.attention.get("form", "f-cancel")?.state,
      "settled-locally",
    );
  } finally {
    resources.stop();
    connection.rpc.close();
  }
});
