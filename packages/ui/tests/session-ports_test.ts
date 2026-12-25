// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import {
  type ClientSession,
  createCurrentClient,
  createIndex,
  createServerResources,
  createSessionActions,
  emptyContent,
  lamp,
  SidecarConnection,
  type SidecarsState,
} from "@otk/client";
import { DEFAULT_PREFS, projectSessionHierarchy } from "@otk/protocol";
import { createRoot, flush, onCleanup } from "solid-js";
import { sessionPorts } from "../shell/session-ports.ts";
import { solidState } from "../state/binding.ts";

async function verifySessionPorts() {
  const calls: unknown[] = [];
  const sidecarsState = solidState<SidecarsState>({
    list: ["local", "remote"].map((id) => ({
      id,
      baseUrl: "",
      label: id,
      status: "connected",
      harness: "connected",
      capabilities: id === "local" ? ["models"] : ["history"],
      connectionVersion: 1,
    })),
  });
  const { state } = sidecarsState;
  const connections = new Map(state.list.map((s) => {
    const connection = new SidecarConnection("http://127.0.0.1:1502", {
      status() {},
      frame() {},
    });
    connection.rpc.call = (method, params) => {
      calls.push([s.id, method, params]);
      return Promise.resolve(null) as never;
    };
    return [s.id, connection] as const;
  }));
  const index = createIndex();
  index.receive("local", {
    t: "index.snapshot",
    rev: 0,
    entries: [{
      id: "original",
      directory: "/original",
      title: "Title",
      projectID: "p",
      status: "idle",
      archived: false,
      timeCreated: 1,
      timeUpdated: 2,
      digest: { state: "digesting", revision: 0, turns: {} },
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    }],
  });
  const resources = createServerResources({
    index,
    factory: solidState,
    sidecars: () => ({
      state,
      subscribe: () => () => {},
      connection: (id) => connections.get(id)!,
      start() {},
      stop() {
        for (const connection of connections.values()) connection.stop();
      },
      add: () => Promise.resolve("added"),
      remove() {},
    }),
  });
  onCleanup(() => resources.stop());
  const target = { sidecarId: "local", sessionID: "original" };
  const session = {
    state: {
      selection: target,
      content: emptyContent(),
      loading: false,
      paging: false,
      exhausted: false,
    },
    models: undefined,
    onToolCompleted: () => () => {},
  } as unknown as ClientSession;
  const actions = createSessionActions({
    resources,
    session,
    current: createCurrentClient(
      () => session.state.selection,
      (id) => connections.get(id)!,
    ),
  });
  const dirty: unknown[] = [];
  const ports = sessionPorts({
    target,
    resources,
    actions,
    session,
    guard: { mark: (owner, value) => dirty.push([owner, value]) },
    choosePermissionAuto: () => Promise.resolve(),
    prefs: () => DEFAULT_PREFS,
    tabs: () => {
      const project = { sidecarId: "local", directory: "/original" };
      const tabs = resources.tabs(project);
      tabs.update(resources.tabSnapshot(project));
      return tabs;
    },
  });
  target.sessionID = "mutated";
  session.state.selection = { sidecarId: "remote", sessionID: "newer" };
  assertEquals(ports.sessionID(), "original");
  assertEquals(ports.composerTarget!(), { task: undefined, session: "Title" });
  const task = {
    id: "task",
    name: "Selected task",
    directory: "/original",
    sessions: ["original"],
    order: 0,
  };
  resources.receive("local", {
    t: "inbox.snapshot",
    generation: "target",
    revision: 0,
    summaryRevision: 0,
    inbox: {
      projects: [],
      tasks: [task],
      seen: {},
      finishes: {},
      pathTemplates: [],
    },
  });
  assertEquals(ports.composerTarget!(), { task: undefined, session: "Title" });
  const original = index.get("local", "original")!;
  resources.receive("local", {
    t: "index.patch",
    rev: 1,
    ops: [{
      op: "upsert",
      entry: {
        ...original,
        hierarchy: projectSessionHierarchy([original], [task]).get(original.id),
      },
    }],
  });
  assertEquals(ports.composerTarget!(), {
    task: "Selected task",
    session: "Title",
  });
  assertEquals(await ports.directory(), "/original");
  await ports.rpc("session.abort", { sessionID: ports.sessionID() });
  await ports.act(() => Promise.resolve());
  assertEquals(calls, [["local", "session.abort", { sessionID: "original" }], [
    "local",
    "projects.visit",
    { directory: "/original", active: true },
  ]]);
  assertEquals([ports.supports("history"), ports.supports("models")], [
    true,
    true,
  ]);
  sidecarsState.update(({ list }) => {
    list[0].status = "reconnecting";
    list[1].status = "reconnecting";
    list[0].connectionVersion = 2;
  });
  flush();
  assertEquals([
    ports.supports("history"),
    ports.supports("models"),
    ports.connected!(),
    ports.connectionKey!(),
  ], [false, true, false, 2]);
  sidecarsState.update(({ list }) => {
    list[0].capabilities = [];
  });
  flush();
  assertEquals(ports.supports("models"), false);
  ports.dirty("permissions", true);
  assertEquals(dirty, [["permissions", true]]);
  assertStrictEquals(ports.prefs(), DEFAULT_PREFS);
  const localAttention = connections.get("local")!.attention;
  localAttention.receive({
    op: "form.upsert",
    request: {
      id: "typed-form",
      owner: { kind: "session", sessionID: "original" },
      directory: "/original",
      title: "Typed form",
      fields: [],
    },
  });
  localAttention.receive({
    op: "question.upsert",
    request: {
      id: "question-form",
      sessionID: "original",
      questions: [],
    },
  });
  // Unlisted question/form stay hidden even if present in RequestLifetimes.
  localAttention.receive({
    op: "question.upsert",
    request: { id: "hidden-q", sessionID: "original", questions: [] },
  });
  localAttention.receive({
    op: "form.upsert",
    request: {
      id: "hidden-f",
      owner: { kind: "session", sessionID: "original" },
      directory: "/original",
      title: "Hidden form",
      fields: [],
    },
  });
  flush();
  assertEquals(ports.questions(), []);
  assertEquals(ports.forms!(), []);
  sidecarsState.update(({ list }) => {
    list[0].status = "connected";
    list[0].harness = "connecting";
  });
  flush();
  resources.receive("local", {
    t: "inbox.snapshot",
    generation: "target",
    revision: 1,
    summaryRevision: 0,
    inbox: {
      projects: [],
      tasks: [task],
      seen: {},
      finishes: {},
      pathTemplates: [],
      entities: {
        "session:original": {
          kind: "session",
          id: "original",
          state: "blocked",
          previous: "none",
          counts: { blocked: 1, working: 0, finished: 0, unseen: 0 },
          evidence: {
            work: false,
            permissions: 0,
            questions: 1,
            forms: 1,
            descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
            requests: {
              permissions: [],
              questions: [{ id: "question-form" }],
              forms: [{ id: "typed-form" }],
            },
          },
        },
      },
    },
  });
  flush();
  assertEquals(ports.questions(), []);
  assertEquals(ports.forms!(), []);
  sidecarsState.update(({ list }) => {
    list[0].harness = "connected";
  });
  flush();
  assertEquals(ports.questions().map((request) => request.id), [
    "question-form",
  ]);
  assertEquals(ports.forms!().map((request) => request.id), ["typed-form"]);
  // The same input reported as a question-presented form shows only once.
  localAttention.receive({
    op: "form.upsert",
    request: {
      id: "question-form",
      owner: { kind: "session", sessionID: "original" },
      directory: "/original",
      title: "Question form",
      presentation: "question",
      fields: [],
    },
  });
  flush();
  assertEquals(ports.forms!().map((request) => request.id), ["typed-form"]);
  // Stale form (fresh: false) stays visible while already displayed, never newly admitted.
  localAttention.receive({
    op: "form.upsert",
    request: {
      id: "typed-form",
      owner: { kind: "session", sessionID: "original" },
      directory: "/original",
      title: "Typed form",
      fields: [],
      fresh: false,
    },
  });
  flush();
  assertEquals(ports.forms!().map((request) => request.id), ["typed-form"]);
  // Content arrays are projections; the one request owner receives retirement.
  localAttention.receive({
    op: "question.remove",
    requestID: "question-form",
    sessionID: "original",
  });
  flush();
  assertEquals(ports.questions(), []);
  assertEquals(ports.forms!().map((request) => request.id), ["typed-form"]);
  // Newly arriving stale form (fresh: false) is not admitted.
  resources.receive("local", {
    t: "inbox.snapshot",
    generation: "target",
    revision: 2,
    summaryRevision: 0,
    inbox: {
      projects: [],
      tasks: [task],
      seen: {},
      finishes: {},
      pathTemplates: [],
      entities: {
        "session:original": {
          kind: "session",
          id: "original",
          state: "blocked",
          previous: "none",
          counts: { blocked: 1, working: 0, finished: 0, unseen: 0 },
          evidence: {
            work: false,
            permissions: 0,
            questions: 0,
            forms: 2,
            descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
            requests: {
              permissions: [],
              questions: [],
              forms: [{ id: "typed-form" }, { id: "stale-new" }],
            },
          },
        },
      },
    },
  });
  localAttention.receive({
    op: "form.upsert",
    request: {
      id: "stale-new",
      owner: { kind: "session", sessionID: "original" },
      directory: "/original",
      title: "Stale new form",
      fields: [],
      fresh: false,
    },
  });
  flush();
  assertEquals(ports.forms!().map((request) => request.id), ["typed-form"]);
  // Permission dock held-slot clears when entity evidence goes stale.
  resources.receive("local", {
    t: "inbox.snapshot",
    generation: "target",
    revision: 3,
    summaryRevision: 0,
    inbox: {
      projects: [],
      tasks: [task],
      seen: {},
      finishes: {},
      pathTemplates: [],
      entities: {
        "session:original": {
          kind: "session",
          id: "original",
          state: "blocked",
          previous: "none",
          counts: { blocked: 1, working: 0, finished: 0, unseen: 0 },
          evidence: {
            work: false,
            permissions: 1,
            questions: 0,
            descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
            permissionSlotHeld: true,
            requests: {
              permissions: [{ id: "perm-held" }],
              questions: [],
            },
          },
        },
      },
    },
  });
  localAttention.receive({
    op: "permission.upsert",
    request: {
      id: "perm-held",
      sessionID: "original",
      kind: "bash",
      title: "Run",
      detail: { kind: "bash", command: "ls" },
      patterns: ["ls"],
      alwaysPatterns: [],
      options: [],
      time: 1,
    },
  });
  flush();
  assertEquals(ports.permissionDock!().request?.id, "perm-held");
  localAttention.receive({
    op: "permission.remove",
    requestID: "perm-held",
    sessionID: "original",
  });
  flush();
  assertEquals(ports.permissionDock!().held?.id, "perm-held");
  resources.inbox("local").entities.stale(true);
  flush();
  assertEquals(ports.permissionDock!().held, undefined);
  resources.inbox("local").entities.stale(false);
  // replyForm routes through SessionActions (intent + act acknowledgement).
  const beforeReply = calls.length;
  await ports.replyForm!({ requestID: "typed-form", answer: { ok: true } });
  const afterReply = calls.slice(beforeReply);
  assertEquals(
    afterReply.map((item) => (item as unknown[])[1]),
    ["form.reply", "projects.visit"],
  );
  const inbox = resources.inbox("local");
  const facts = () =>
    ports.entityFacts!({
      sessionID: "unleased",
      turnID: "historical",
      timing: { state: "known", start: 100, end: 2100, workingMs: 2000 },
      outcomeTime: { state: "known", at: 2200, source: "completed" },
    });
  const historicalCard = facts();
  for (
    const [generation, activity] of [["first", "working"], [
      "reconnected",
      "none",
    ]] as const
  ) {
    // This reducer consumes only the welcome edge; other welcome fields belong
    // to the connection, not the inbox owner under test.
    inbox.receive({ t: "welcome" } as import("@otk/protocol").ServerFrame);
    inbox.receive({
      t: "inbox.snapshot",
      generation,
      revision: 1,
      inbox: {
        tasks: [],
        projects: [],
        pathTemplates: [],
        seen: {},
        finishes: {},
        entities: {
          "session:unleased": {
            kind: "session",
            id: "unleased",
            state: activity,
            previous: "none",
            counts: {
              working: Number(activity === "working"),
              blocked: 0,
              finished: 0,
              unseen: 0,
            },
          },
        },
      },
    });
    assertEquals(ports.entry("unleased"), undefined);
    assertEquals(
      lamp(historicalCard.session.entities!, "session:unleased"),
      activity,
    );
    assertEquals(facts().reply?.working.value, 2000);
    assertEquals(facts().reply?.completed.value, 2200);
  }
}

if (import.meta.main) {
  await createRoot(async (dispose) => {
    try {
      await verifySessionPorts();
    } finally {
      dispose();
    }
  });
} else {
  Deno.test("session ports capture target once while capability and resource getters stay live", async () => {
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  });
}
