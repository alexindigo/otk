// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  activeFailureSignature,
  CommandHub,
  createEntityStateStore,
  type EntryChanges,
  NotificationHub,
  operationFailure,
  operationFailureNote,
  RequestFailure,
  type SidecarConnection,
} from "@otk/client";
import {
  DEFAULT_PREFS,
  type EntityState,
  type IndexEntry,
} from "@otk/protocol";
import {
  applicationNotifications,
  operationReportsDuringStartup,
  serverNotifications,
} from "../shell/notifications.ts";
import { ManualClock } from "../../../tests/support/manual-clock.ts";
import { registerToastChannel } from "../features/notify/toast.ts";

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
