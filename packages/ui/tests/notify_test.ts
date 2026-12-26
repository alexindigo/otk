// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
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
import {
  attentionBadge,
  faviconSVG,
  markDataURL,
} from "../features/notify/badge.ts";

function badgeFixture(fetch: typeof globalThis.fetch) {
  const attributes = new Map([
    ["href", "/original.png"],
    ["title", "Original"],
  ]);
  const icon = {
    get href() {
      return attributes.get("href") ?? "";
    },
    set href(value: string) {
      attributes.set("href", value);
    },
    get title() {
      return attributes.get("title") ?? "";
    },
    set title(value: string) {
      attributes.set("title", value);
    },
    getAttribute: (key: string) => attributes.get(key) ?? null,
    setAttribute: (key: string, value: string) => attributes.set(key, value),
    removeAttribute: (key: string) => attributes.delete(key),
  };
  let disconnected = false;
  const globals = {
    document: {
      querySelector: () => icon,
      documentElement: {},
    },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    MutationObserver: class {
      observe() {}
      disconnect() {
        disconnected = true;
      }
    },
    fetch,
  };
  const saved = Object.keys(globals).map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  return {
    icon,
    svg: () =>
      decodeURIComponent(icon.href.slice("data:image/svg+xml,".length)),
    disconnected: () => disconnected,
    [Symbol.dispose]() {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

Deno.test("favicon mark arrival paints the latest count, not the count at fetch", async () => {
  const response = Promise.withResolvers<Response>();
  const body = Promise.withResolvers<ArrayBuffer>();
  const reading = Promise.withResolvers<void>();
  using fixture = badgeFixture(() => response.promise);
  const badge = attentionBadge(new URL("https://example.test/mark.png"));
  try {
    badge.update(1);
    badge.update(7);
    assertStringIncludes(fixture.svg(), ">7</text>");
    assertEquals(fixture.svg().includes("<image"), false);
    response.resolve({
      ok: true,
      arrayBuffer() {
        reading.resolve();
        return body.promise;
      },
    } as Response);
    await reading.promise;
    badge.update(9);
    body.resolve(new Uint8Array([0, 1, 2]).buffer);
    await body.promise;
    assertStringIncludes(
      fixture.svg(),
      '<image href="data:image/png;base64,AAEC"',
    );
    assertStringIncludes(fixture.svg(), ">9</text>");
    assertEquals(fixture.icon.title, "9 sessions need attention");
  } finally {
    badge.stop();
  }
});

Deno.test("favicon teardown fences a mark body that resolves after stop", async () => {
  const body = Promise.withResolvers<ArrayBuffer>();
  const reading = Promise.withResolvers<void>();
  let signal: AbortSignal | null | undefined;
  using fixture = badgeFixture((_input, init) => {
    signal = init?.signal;
    return Promise.resolve({
      ok: true,
      arrayBuffer() {
        reading.resolve();
        return body.promise;
      },
    } as Response);
  });
  const badge = attentionBadge(new URL("https://example.test/mark.png"));
  try {
    badge.update(3);
    await reading.promise;
    badge.stop();
    assertEquals(signal?.aborted, true);
    assertEquals(fixture.disconnected(), true);
    body.resolve(new Uint8Array([1, 2, 3]).buffer);
    await body.promise;
    assertEquals(fixture.icon.href, "/original.png");
    assertEquals(fixture.icon.title, "Original");
  } finally {
    badge.stop();
  }
});

for (const failure of ["rejected", "non-OK"] as const) {
  Deno.test(`favicon ${failure} mark response keeps the latest count`, async () => {
    const response = Promise.withResolvers<Response>();
    let reads = 0;
    using fixture = badgeFixture(() => response.promise);
    const badge = attentionBadge(new URL("https://example.test/mark.png"));
    try {
      badge.update(4);
      if (failure === "rejected") {
        response.reject(new Error("Mark unavailable"));
      } else {
        response.resolve({
          ok: false,
          arrayBuffer() {
            reads++;
            return Promise.resolve(new ArrayBuffer(0));
          },
        } as Response);
      }
      await response.promise.catch(() => {});
      await Promise.resolve();
      assertStringIncludes(fixture.svg(), ">4</text>");
      assertEquals(fixture.svg().includes("<image"), false);
      assertEquals(fixture.icon.title, "4 sessions need attention");
      assertEquals(reads, 0);
      badge.update(6);
      assertStringIncludes(fixture.svg(), ">6</text>");
    } finally {
      badge.stop();
    }
  });
}

Deno.test("a badge without an injected mark paints the count without fetching", () => {
  let fetches = 0;
  const icon = { href: "", title: "", remove() {} };
  const globals = {
    document: {
      querySelector: () => null,
      createElement: () => icon,
      head: { append() {} },
      documentElement: {},
    },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    fetch: () => {
      fetches++;
      throw new Error("An absent mark must not start a fetch");
    },
  };
  const saved = Object.keys(globals).map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  let badge: ReturnType<typeof attentionBadge> | undefined;
  try {
    badge = attentionBadge();
    badge.update(2);
    assertEquals(fetches, 0);
    assertEquals(icon.title, "2 sessions need attention");
    const svg = decodeURIComponent(
      icon.href.slice("data:image/svg+xml,".length),
    );
    assertStringIncludes(svg, ">2</text>");
    assertEquals(svg.includes("<image"), false);
  } finally {
    badge?.stop();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

Deno.test("favicon mark data URL preserves the exact PNG bytes", () => {
  assertEquals(
    markDataURL(new Uint8Array([0, 1, 2, 253, 254, 255])),
    "data:image/png;base64,AAEC/f7/",
  );
  assertEquals(markDataURL(new Uint8Array()), "data:image/png;base64,");
});

Deno.test("favicon SVG preserves the transparent mark and paints the count last", () => {
  const input = { font: '"Quoted" & <unsafe>', attention: "#f00", bg: "#123" };
  const mark = markDataURL(new Uint8Array([0, 1, 2]));
  const empty = faviconSVG({ ...input, count: 0 });
  assertEquals(
    empty,
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"></svg>',
  );
  const quiet = faviconSVG({ ...input, mark, count: 0 });
  assertStringIncludes(
    quiet,
    `<image href="${mark}" width="32" height="32" preserveAspectRatio="xMidYMid meet"/>`,
  );
  assertEquals(/<circle|<text|<rect/.test(quiet), false);
  for (const [count, text] of [[1, "1"], [120, "99+"]] as const) {
    for (const source of [undefined, mark]) {
      const svg = faviconSVG({ ...input, mark: source, count });
      assertEquals(svg.includes("<image"), !!source);
      assertStringIncludes(svg, '<circle cx="23" cy="9" r="9" fill="#f00"/>');
      assertStringIncludes(
        svg,
        'font-family="&quot;Quoted&quot; &amp; &lt;unsafe&gt;"',
      );
      assertMatch(
        svg,
        new RegExp(`>${text.replace("+", "\\+")}</text></svg>$`),
      );
      assertEquals(svg.includes("<rect"), false);
    }
  }
});

Deno.test("a pending question alert survives when the keyed question resolves before enrichment", async () => {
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
  const entities = createEntityStateStore({ read: () => ({}) });
  let emit: ((changes: EntryChanges) => void) | undefined;
  let reply = Promise.withResolvers<{ id: string; sessionID: string }[]>();
  const connection = {
    supports: (kind: string) => kind === "questions",
    requests: { observeOperations: () => () => {} },
    rpc: { call: () => reply.promise },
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
    publish(["first", "second"]);
    publish(["second"]);
    reply.resolve([{ id: "second", sessionID: id }]);
    await reply.promise;
    assertEquals(key(), "question/second");
    reply = Promise.withResolvers();
    publish(["third", "second"]);
    reply.resolve([{ id: "second", sessionID: id }, {
      id: "third",
      sessionID: id,
    }]);
    await reply.promise;
    assertEquals(key(), "question/third");
    reply = Promise.withResolvers();
    publish(["fourth", "third"]);
    reply.resolve([]);
    await reply.promise;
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
