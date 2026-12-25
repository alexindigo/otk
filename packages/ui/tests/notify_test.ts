// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  activeFailureSignature,
  CommandHub,
  createBranchHistory,
  createDrafts,
  createEntityStateStore,
  createTranscript,
  type EntryChanges,
  NotificationHub,
  operationFailure,
  operationFailureNote,
  RequestFailure,
  RequestLifetimes,
  SidecarConnection,
} from "@otk/client";
import {
  type AssistantMessage,
  type ClientFrame,
  coreRequestMetadata,
  createRequestMetadata,
  DEFAULT_PREFS,
  type EntityState,
  type IndexEntry,
  type RequestControl,
} from "@otk/protocol";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";
import {
  applicationNotifications,
  operationReportsDuringStartup,
  serverNotifications,
} from "../shell/notifications.ts";
import { ManualClock } from "../../../tests/support/manual-clock.ts";
import { registerToastChannel } from "../features/notify/toast.ts";

Deno.test("a pending question alert survives when the keyed question resolves before enrichment", () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const globals = {
    document: Object.assign(new EventTarget(), {
      querySelector: () => null,
      createElement: () => ({ remove() {} }),
      head: { append() {} },
      documentElement: {},
      hasFocus: () => true,
      visibilityState: "visible",
    }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  const saved = Object.keys(globals).map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const id = "tstv1-asking";
  const entry: IndexEntry = {
    id,
    directory: "/fixture",
    title: "Asking for input",
    projectID: "fixture",
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle",
    digest: { state: "digesting", revision: 0, turns: {} },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const entitiesState: Record<string, EntityState> = {};
  const entities = createEntityStateStore({ read: () => entitiesState });
  let emit: ((changes: EntryChanges) => void) | undefined;
  let rpcCalls = 0;
  const attention = new RequestLifetimes();
  const connection = {
    supports: (kind: string) => kind === "questions" || kind === "forms",
    attention,
    requests: { observeOperations: () => () => {} },
    rpc: {
      call: () => {
        rpcCalls++;
        return Promise.reject(
          new Error("raw question.list must not be called"),
        );
      },
    },
  } as unknown as SidecarConnection;
  const app = applicationNotifications({
    commands: new CommandHub(),
    prefs: () => ({
      ...DEFAULT_PREFS,
      "notify.toast": true,
      "notify.os": false,
      "notify.sound": false,
    }),
    selection: () => undefined,
    viewing: () => false,
    entry: () => entry,
    observeEntries: (_, listener) => {
      emit = listener;
      return () => emit = undefined;
    },
    entities: () => entities,
    connection: () => connection,
  });
  let revision = 0;
  const publish = (questions: string[]) => {
    const counts = {
      blocked: +!!questions.length,
      working: 0,
      finished: 0,
      unseen: 0,
    };
    const entity: EntityState = {
      id,
      kind: "session",
      state: questions.length ? "blocked" : "none",
      previous: "none",
      counts,
      evidence: {
        work: false,
        descendants: counts,
        questions: questions.length,
        permissions: 0,
        requests: {
          permissions: [],
          questions: questions.map((id) => ({ id })),
        },
      },
    };
    entitiesState[`session:${id}`] = entity;
    entities.observe([`session:${id}`], "live");
    emit?.({
      generation: "fixed",
      baseline: revision === 0,
      revision: revision++,
      changes: [{ id, after: entry, entity }],
    });
  };
  const key = () => app.toast.state.items[0]?.note.dismissalKey;
  try {
    app.receive("local", {
      t: "error",
      code: "fixture",
      reason: "client-outdated",
      message: "Do not emit a separate diagnostic",
    });
    publish([]);
    attention.receive({
      op: "question.upsert",
      request: { id: "first", sessionID: id, questions: [] },
    });
    attention.receive({
      op: "question.upsert",
      request: { id: "second", sessionID: id, questions: [] },
    });
    publish(["first", "second"]);
    assertEquals(key(), "question/second");
    attention.receive({
      op: "question.remove",
      requestID: "first",
      sessionID: id,
    });
    publish(["second"]);
    assertEquals(key(), "question/second");
    attention.receive({
      op: "question.upsert",
      request: { id: "third", sessionID: id, questions: [] },
    });
    publish(["third", "second"]);
    assertEquals(key(), "question/third");
    // When RequestLifetimes has pending requests that EntityStateStore hides, retract.
    entitiesState[`session:${id}`] = {
      ...entitiesState[`session:${id}`],
      evidence: {
        work: false,
        descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
        questions: 0,
        permissions: 0,
        requests: { permissions: [], questions: [] },
      },
    };
    entities.observe([`session:${id}`], "live");
    emit?.({
      generation: "fixed",
      baseline: false,
      revision: revision++,
      changes: [{
        id,
        after: entry,
        entity: {
          id,
          kind: "session",
          state: "blocked",
          previous: "none",
          counts: { blocked: 1, working: 0, finished: 0, unseen: 0 },
          evidence: {
            work: false,
            descendants: { blocked: 1, working: 0, finished: 0, unseen: 0 },
            questions: 2,
            permissions: 0,
            requests: {
              permissions: [],
              questions: [{ id: "fourth" }, { id: "third" }],
            },
          },
        },
      }],
    });
    assertEquals(app.toast.state.items, []);
    assertEquals(rpcCalls, 0);
  } finally {
    app.stop();
    entities.stop();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

Deno.test("form notifications use RequestLifetimes and presentedOnScreen clears descendant notes", () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const globals = {
    document: Object.assign(new EventTarget(), {
      querySelector: () => null,
      createElement: () => ({ remove() {} }),
      head: { append() {} },
      documentElement: {},
      hasFocus: () => true,
      visibilityState: "visible",
    }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  const saved = Object.keys(globals).map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const makeEntry = (id: string, parentID?: string): IndexEntry => ({
    id,
    parentID,
    directory: "/fixture",
    title: id,
    projectID: "fixture",
    timeCreated: 1,
    timeUpdated: 2,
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
  const entries = new Map<string, IndexEntry>([
    ["parent", makeEntry("parent")],
    ["child", makeEntry("child", "parent")],
  ]);
  const entitiesState: Record<string, EntityState> = {};
  const entities = createEntityStateStore({ read: () => entitiesState });
  let emit: ((changes: EntryChanges) => void) | undefined;
  let selected: { sidecarId: string; sessionID: string } | undefined;
  const attention = new RequestLifetimes();
  const connection = {
    supports: (kind: string) => kind === "forms",
    attention,
    requests: { observeOperations: () => () => {} },
    rpc: { call: () => Promise.reject(new Error("unexpected rpc")) },
  } as unknown as SidecarConnection;
  const app = applicationNotifications({
    commands: new CommandHub(),
    prefs: () => ({
      ...DEFAULT_PREFS,
      "notify.toast": true,
      "notify.os": false,
      "notify.sound": false,
    }),
    selection: () => selected,
    viewing: () => !!selected,
    transcript: () => false, // Saved branch view: ctx.open is undefined, ctx.requests is live.
    entry: (_, id) => entries.get(id),
    observeEntries: (_, listener) => {
      emit = listener;
      return () => emit = undefined;
    },
    entities: () => entities,
    connection: () => connection,
  });
  let revision = 0;
  const publishForm = (id: string, forms: string[]) => {
    const counts = {
      blocked: +!!forms.length,
      working: 0,
      finished: 0,
      unseen: 0,
    };
    const entity: EntityState = {
      id,
      kind: "session",
      state: forms.length ? "blocked" : "none",
      previous: "none",
      counts,
      evidence: {
        work: false,
        descendants: counts,
        permissions: 0,
        questions: 0,
        ...(forms.length ? { forms: forms.length } : {}),
        requests: {
          permissions: [],
          questions: [],
          ...(forms.length ? { forms: forms.map((fid) => ({ id: fid })) } : {}),
        },
      },
    };
    entitiesState[`session:${id}`] = entity;
    entities.observe([`session:${id}`], "live");
    emit?.({
      generation: "fixed",
      baseline: revision === 0,
      revision: revision++,
      changes: [{ id, after: entries.get(id), entity }],
    });
  };
  try {
    app.receive("local", {
      t: "error",
      code: "fixture",
      reason: "client-outdated",
      message: "init",
    });
    publishForm("parent", []);
    attention.receive({
      op: "form.upsert",
      request: {
        id: "f-child",
        owner: { kind: "session", sessionID: "child" },
        directory: "/fixture",
        title: "Child form",
        fields: [],
      },
    });
    publishForm("child", ["f-child"]);
    assertEquals(
      app.toast.state.items.map((item) => [
        item.note.kind,
        item.note.dismissalKey,
      ]),
      [["form", "form/f-child"]],
    );
    // Switching to parent's saved branch keeps ctx.requests live and retracts descendant form note via presentedOnScreen.
    selected = { sidecarId: "local", sessionID: "parent" };
    app.update();
    assertEquals(app.toast.state.items, []);
  } finally {
    app.stop();
    entities.stop();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

Deno.test("startup operation reports keep retirement across attachment", () => {
  const port = operationReportsDuringStartup();
  const retired = port.report(
    operationFailure(new Error("Retired before attachment")),
  );
  const buffered = port.report(operationFailure(new Error("Buffered")));
  if (retired) retired();
  const delivered: unknown[] = [], retracted: unknown[] = [];
  port.attach(({ cause }) => {
    delivered.push(cause);
    return () => retracted.push(cause);
  });
  assertEquals(delivered.map(String), ["Error: Buffered"]);
  if (buffered) buffered();
  const live = port.report(operationFailure(new Error("Live")));
  if (live) live();
  assertEquals(delivered.map(String), ["Error: Buffered", "Error: Live"]);
  assertEquals(retracted, delivered);
});

Deno.test("persistent server delivery dedupes retries and honors dismissal until the state changes", () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const hub = new NotificationHub(
    () => ({ channels: ["toast"] }),
    async () => {},
    (error) => {
      throw error;
    },
  );
  const servers = serverNotifications(hub);
  const { model, stop } = registerToastChannel(hub);
  try {
    const sidecar = { id: "local", label: "This server" };
    const outage = {
      kind: "unreachable",
      since: 10,
      outage: {
        since: 10,
        check: {
          kind: "waiting",
          nextCheckAt: 1000,
          waitMs: 1000,
          attempts: 0,
        },
      },
    } as const;
    const offline = { ...sidecar, continuity: outage };
    servers.update([offline]);
    const first = model.state.items[0];
    servers.update([{ ...offline, continuity: { ...outage } }]);
    assertEquals(model.state.items[0].delivery === first.delivery, true);
    assertEquals(clock.pending, 0);
    clock.advanceTo(7000);
    assertEquals(model.state.items.length, 1);
    first.delivery.dismiss();
    servers.update([{
      ...sidecar,
      continuity: {
        kind: "live",
        outage: { since: 10, check: { kind: "back", attempts: 1 } },
      },
    }]);
    assertEquals(model.state.items.length, 0);
    servers.update([{
      ...sidecar,
      continuity: { kind: "updated", reason: "assets", build: "b" },
    }]);
    assertEquals(model.state.items.map(({ note }) => note.title), [
      "OTK was updated",
    ]);
    servers.update([]);
    assertEquals(model.state.items.length, 0);
  } finally {
    stop();
    hub.stop();
  }
});

Deno.test("toast hold preserves a transient and restarts a full six seconds", () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const advance = (ms: number) => clock.advanceTo(clock.now() + ms);
  const hub = new NotificationHub(
    () => ({ channels: ["toast"] }),
    async () => {},
    (error) => {
      throw error;
    },
  );
  const toast = registerToastChannel(hub);
  const { model } = toast;
  try {
    hub.publish({ id: "done", kind: "done", title: "Done", actions: [] });
    advance(3000);
    model.hold("done", true);
    advance(7000);
    assertEquals(model.state.items.map(({ note }) => note.id), ["done"]);
    model.hold("done", false);
    advance(5999);
    assertEquals(model.state.items.length, 1);
    advance(1);
    assertEquals(model.state.items.length, 0);
    model.hold("done", false);
    hub.publish({
      id: "permission",
      kind: "permission",
      title: "Permission",
      actions: [],
    });
    model.hold("permission", true);
    model.hold("permission", false);
    assertEquals(clock.pending, 0);
    advance(7000);
    assertEquals(model.state.items.map(({ note }) => note.id), ["permission"]);
  } finally {
    toast.stop();
    hub.stop();
  }
});

Deno.test("a new episode in a held toast keeps its slot but not its old delivery", () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const advance = (ms: number) => clock.advanceTo(clock.now() + ms);
  const hub = new NotificationHub(
    () => ({ channels: ["toast"] }),
    () => Promise.resolve(),
    (error) => {
      throw error;
    },
  );
  const { model, stop } = registerToastChannel(hub);
  try {
    hub.publish({
      id: "storage",
      dismissalKey: "down",
      kind: "error",
      title: "Unavailable",
      actions: [],
    });
    const old = model.state.items[0].delivery;
    model.hold("storage", true);
    hub.publish({ id: "other", kind: "error", title: "Other", actions: [] });
    hub.publish({
      id: "storage",
      dismissalKey: "up",
      kind: "info",
      title: "Restored",
      actions: [],
    });
    old.dismiss();
    advance(7000);
    assertEquals(model.state.items.map(({ note }) => note.title), [
      "Other",
      "Restored",
    ]);
    model.hold("storage", false);
    advance(6000);
    assertEquals(model.state.items.map(({ note }) => note.title), ["Other"]);
  } finally {
    stop();
    hub.stop();
  }
});
Deno.test("toast consumer keeps keyed active/error replacements past old transient deadlines and expires information at six seconds", () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const hub = new NotificationHub(
    () => ({ channels: ["toast"] }),
    async () => {},
    (error) => {
      throw error;
    },
  );
  const toast = registerToastChannel(hub);
  try {
    hub.publish({ id: "slot", kind: "info", title: "Old info", actions: [] });
    const old = toast.model.state.items[0];
    hub.publish({
      id: "slot",
      kind: "error",
      title: "Sticky replacement",
      actions: [],
    });
    old.delivery.dismiss();
    hub.publish({
      id: "transient",
      kind: "info",
      title: "Six seconds",
      actions: [],
    });
    hub.publish({
      id: "input",
      kind: "permission",
      title: "Active input",
      actions: [],
    });
    assertEquals(toast.model.state.items.map((item) => item.note.id), [
      "input",
      "transient",
      "slot",
    ]);
    clock.advanceTo(5999);
    assertEquals(
      toast.model.state.items.some((item) => item.note.id === "transient"),
      true,
    );
    clock.advanceTo(6000);
    assertEquals(
      toast.model.state.items.map((item) => [item.note.id, item.note.title]),
      [["input", "Active input"], ["slot", "Sticky replacement"]],
    );
    toast.model.state.items.find((item) => item.note.id === "slot")!.delivery
      .dismiss();
    hub.refresh();
    assertEquals(toast.model.state.items.map((item) => item.note.id), [
      "input",
    ]);
  } finally {
    hub.stop();
    toast.stop();
  }
});

Deno.test("identical active failure notices coalesce into one toast across all failure kinds while distinct failures stay separate", () => {
  const hub = new NotificationHub(
    () => ({ channels: ["toast"] }),
    async () => {},
    (error) => {
      throw error;
    },
  );
  const toast = registerToastChannel(hub);
  const publishFailure = (
    code: string,
    reason: string,
    directory: string,
    action = "sessions.list",
    outcome?: "rejected" | "unavailable",
  ) => {
    const note = operationFailureNote(
      operationFailure(
        new RequestFailure({
          code,
          retry: "none",
          diagnosticID: crypto.randomUUID(),
          facts: {
            action,
            ...(outcome ? { outcome } : {}),
            target: { sidecarId: "local", directory },
            reason,
          },
        }),
      ),
    )!;
    hub.publish(note);
  };
  try {
    // 10 identical provider-auth failures on the same project coalesce to 1 toast.
    assertEquals(
      activeFailureSignature({
        id: "info-1",
        kind: "info",
        title: "Info",
        actions: [],
      }),
      undefined,
    );
    for (let i = 0; i < 10; i++) {
      publishFailure(
        "provider-auth",
        "Sign in to provider in Settings > Providers",
        "/projects/otk",
      );
    }
    assertEquals(toast.model.state.items.length, 1);
    assertEquals(toast.model.remaining().length, 0);

    // Identical warning/unavailable failures also coalesce into 1 toast.
    for (let i = 0; i < 5; i++) {
      publishFailure(
        "native.unavailable",
        "The agent is unavailable.",
        "/projects/otk",
        "sessions.list",
        "unavailable",
      );
    }
    assertEquals(toast.model.state.items.length, 2);

    // Distinct project, distinct operation, or distinct error code stay separate.
    publishFailure(
      "provider-auth",
      "Sign in to provider in Settings > Providers",
      "/projects/other",
    );
    publishFailure(
      "native.rejected",
      "Permission denied",
      "/projects/otk",
      "project.update",
    );
    assertEquals(toast.model.state.items.length, 4);
    assertEquals(toast.model.remaining().length, 1);

    // Dismissing an active notice allows a later identical failure to appear again.
    toast.model.state.items[0].delivery.dismiss();
    assertEquals(toast.model.state.items.length, 3);
    publishFailure(
      "native.rejected",
      "Permission denied",
      "/projects/otk",
      "project.update",
    );
    assertEquals(toast.model.state.items.length, 4);
  } finally {
    hub.stop();
    toast.stop();
  }
});

Deno.test("speculative bodyOnly copy-source prefetch never emits a global error toast while explicit branch-save errors still surface", async () => {
  const metadata = createRequestMetadata();
  for (
    const method of [
      "history.messages",
      "history.prompt",
      "savedBranches.list",
      "savedBranches.summary",
      "savedBranches.read",
      "savedBranches.importStatus",
    ] as const
  ) {
    assertEquals(
      metadata.get(method)?.presentation,
      "feature-owned",
      `${method} must declare feature-owned presentation`,
    );
  }
  assertEquals(
    coreRequestMetadata["history.messages"].pending.toLowerCase().includes(
      "branch",
    ),
    false,
    "history.messages pending label must not fabricate branch-save wording",
  );

  const globals = {
    document: Object.assign(new EventTarget(), {
      querySelector: () => null,
      createElement: () => ({ remove() {} }),
      head: { append() {} },
      documentElement: {},
      hasFocus: () => true,
      visibilityState: "visible",
    }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  const saved = Object.keys(globals).map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }

  const reply: AssistantMessage = {
    id: "step-reply",
    sessionID: "tstv1-copy",
    role: "assistant",
    replyTo: "prompt-1",
    model: { provider: "test", model: "test" },
    agent: "build",
    tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    interrupted: false,
    time: { created: 1, completed: 2 },
    parts: [{ id: "part-reply", kind: "text", synthetic: false, blocks: [] }],
  };
  const sent: RequestControl[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  connection.subscribe = () => {};
  connection.supports = () => false;
  connection.send = (frame: ClientFrame) => {
    if (frame.t !== "request") return;
    sent.push(frame);
    if (frame.method === "session.messages") {
      queueMicrotask(() => {
        connection.rpc.receive({
          t: "request.result",
          ref: frame.ref,
          seq: 1,
          outcome: {
            ok: true,
            result: fixturePage(reply.sessionID, [reply]),
          },
        });
      });
      return;
    }
    if (
      frame.method === "history.messages" ||
      frame.method === "savedBranches.capture"
    ) {
      queueMicrotask(() => {
        connection.rpc.receive({
          t: "request.result",
          ref: frame.ref,
          seq: 1,
          outcome: {
            ok: false,
            error: {
              code: frame.method === "history.messages"
                ? "unsupported"
                : "archive.unavailable",
              retry: "none",
              diagnosticID: `diag-${frame.ref.key}`,
              facts: {
                reason: frame.method === "history.messages"
                  ? "Exact message context unavailable"
                  : "Archive storage unavailable",
              },
            },
          },
        });
      });
    }
  };
  connection.requests.connect(
    { id: crypto.randomUUID(), expiresAt: Date.now() + 60_000 },
    64,
  );
  const entities = createEntityStateStore({ read: () => ({}) });
  const app = applicationNotifications({
    commands: new CommandHub(),
    prefs: () => ({
      ...DEFAULT_PREFS,
      "notify.toast": true,
      "notify.os": false,
      "notify.sound": false,
    }),
    selection: () => undefined,
    viewing: () => false,
    entry: () => undefined,
    observeEntries: () => () => {},
    entities: () => entities,
    connection: () => connection,
  });
  const transcript = createTranscript(
    { sidecarId: "local", sessionID: reply.sessionID },
    () => connection,
    () => undefined,
    (read) => read(),
  );
  const drafts = createDrafts();
  const branchHistory = createBranchHistory({
    storage: null,
    archive: () => ({
      list: () => Promise.resolve([]),
      read: () => Promise.resolve([]),
      capture: (sessionID, id, _boundary, _created, drafts, signal) =>
        connection.rpc.call("savedBranches.capture", {
          profile: crypto.randomUUID(),
          id,
          sessionID,
          drafts: drafts.length,
        }, { signal }),
      addDraft: () => Promise.resolve(false),
      summary: () => Promise.resolve(null),
      remove: () => Promise.resolve(null),
      settle: () => Promise.resolve(null),
      importLegacy: () => Promise.resolve(),
    }),
    drafts,
    attachments: (parts) => Promise.resolve(parts),
    server: () => "http://example.test",
    feedback: () => connection.rpc.feedback(reply.sessionID),
    reportOperation: app.report,
    page: (_target, before, signal, scope) =>
      transcript.snapshotPage(before, signal, scope),
    prompt: () => Promise.resolve(null),
    source: (_target, ref) =>
      Promise.resolve({
        kind: "fixture",
        preview: ref,
        bytes: ref.length,
        truncated: false,
      }),
    session: () =>
      Promise.resolve({
        id: reply.sessionID,
        title: "Copy session",
        directory: "/project",
        projectID: "p",
        archived: false,
        time: { created: 1, updated: 2 },
        revert: {
          boundaryID: "prompt-1",
          messageIDs: ["prompt-1"],
          files: [],
        },
      }),
  });
  try {
    app.receive("local", {
      t: "welcome",
      protocol: 1,
      server: "test",
      build: "test",
      capabilities: {},
    } as never);
    transcript.temperature("screen");
    for (let i = 0; i < 40; i++) await Promise.resolve();
    transcript.projection.boundaries([{
      turnID: "prompt-1",
      firstID: reply.id,
      lastID: reply.id,
      complete: true,
    }]);
    transcript.projection.park([reply.id]);

    // 1. Speculative hover/focus bodyOnly prefetch rejects with `unsupported`:
    //    resolves silently, emits ZERO global error toasts, and is not retained.
    let copyPresentation: string | undefined;
    const stopObserve = connection.requests.observeOperations((state) => {
      if (state.method === "history.messages") {
        copyPresentation = state.presentation;
      }
    });
    await transcript.prepareSource?.(reply.id, (part) => part.id);
    stopObserve();
    assertEquals(copyPresentation, "background");
    assertEquals(app.toast.state.items, []);
    assertEquals(
      connection.requests.operations(reply.sessionID).filter((op) =>
        op.state.method === "history.messages"
      ),
      [],
    );

    // 2. Explicit user-triggered branch save failure still surfaces cleanly
    //    through branch-history's own error reporting (one toast, no duplicate).
    const saveFailure = await branchHistory.prepare(
      { sidecarId: "local", sessionID: reply.sessionID },
      "prompt-1",
      { boundaryID: "prompt-1", messageIDs: ["prompt-1"], files: [] },
    ).catch((cause) => cause);
    assertEquals(saveFailure instanceof RequestFailure, true);
    assertEquals(
      app.toast.state.items.map(({ note }) => note.title),
      ["Saving the earlier conversation failed"],
    );
  } finally {
    transcript.stop();
    app.stop();
    entities.stop();
    connection.stop();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
