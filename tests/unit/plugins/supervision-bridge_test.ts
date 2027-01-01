// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { tempDir, test } from "../../support/resources.ts";
import {
  OtkDb,
  type PluginControl,
  pluginPolicyMigrations,
  PluginPolicyStore,
  pluginStorageMigrations,
  PluginStore,
} from "@otk/store";
import type { EntityState, IndexMetadata } from "@otk/protocol";
import type { SessionEntityListener } from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";
import type { PluginAuthority } from "../../../core/plugins/host.ts";
import type {
  PluginHook,
  PluginSource,
} from "../../../core/plugins/manifest.ts";
import { SupervisionBridge } from "../../../core/plugins/supervision-bridge.ts";
import {
  hasNoPendingActivity,
  liveRunEnded,
  type OccurrenceFence,
  type PendingPluginEffect,
  settledOccurrence,
  supersededLiveRunEnded,
} from "../../../core/plugins/supervision-events.ts";

const counts = { blocked: 0, working: 0, finished: 0, unseen: 0 };
function state(
  terminal = 10,
  evidence: Partial<NonNullable<EntityState["evidence"]>> = {},
  fields: Partial<EntityState> = {},
): EntityState {
  return {
    kind: "session",
    id: "s",
    state: "finished",
    previous: "working",
    counts,
    terminal,
    outcome: "succeeded",
    terminalOrigin: "live",
    evidence: {
      work: false,
      permissions: 0,
      nativePendingPermissions: 0,
      questions: 0,
      descendants: { ...counts, activeWork: 0, pendingInputs: 0 },
      settlement: {
        id: terminal,
        outcome: "succeeded",
        live: true,
        unseen: true,
      },
      ...evidence,
    },
    ...fields,
  };
}
function metadata(
  id = "s",
  fields: Partial<IndexMetadata> = {},
): IndexMetadata {
  return {
    id,
    title: id,
    projectID: "p",
    directory: "/p",
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 1,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...fields,
  };
}
function owner(
  generation = 1,
  source: PluginSource = "builtin",
  pluginId = "example",
) {
  const abort = new AbortController();
  const authority: PluginAuthority = {
    source,
    pluginId,
    generation,
    signal: abort.signal,
    current: () => !abort.signal.aborted,
  };
  return { authority, abort: () => abort.abort() };
}
interface Sent {
  authority: PluginAuthority;
  hook: PluginHook;
  payload: Record<string, unknown>;
  sessionID: string;
}
async function fixture() {
  const db = new OtkDb(await tempDir("plugin-supervision-"), [
    pluginPolicyMigrations,
    pluginStorageMigrations,
  ], { busyms: 1000 });
  const policy = new PluginPolicyStore(db), storage = new PluginStore(db);
  const index = new IndexStore();
  index.upsert(metadata());
  let listen: SessionEntityListener | undefined;
  const sent: Sent[] = [];
  let dispatch: ((event: Sent) => Promise<void>) | undefined;
  let pendingEffect: PendingPluginEffect | undefined;
  function control(
    sessionID = "s",
    fields: Partial<PluginControl> = {},
  ): PluginControl {
    const row = {
      source: "builtin" as const,
      pluginId: "example",
      controlId: "watch",
      sessionID,
      enabled: true,
      baselineTerminal: 0,
      updatedAt: 1,
      ...fields,
    };
    return db.write((tx) => policy.setControl(row, undefined, tx)!);
  }
  control();
  const diagnostics: unknown[] = [];
  const bridge = new SupervisionBridge({
    policy,
    storage,
    index,
    inbox: {
      observeEntities(listener) {
        listen = listener;
        return () => {
          listen = undefined;
        };
      },
    },
    dispatch: (authority, hook, payload, sessionID) => {
      const event = {
        authority,
        hook,
        payload: payload as Record<string, unknown>,
        sessionID,
      };
      sent.push(event);
      return dispatch?.(event) ?? Promise.resolve();
    },
    now: () => 123,
    pendingEffect: () => pendingEffect,
    diagnostic: (error) => diagnostics.push(error),
  });
  const primary = owner();
  return {
    bridge,
    db,
    policy,
    storage,
    index,
    sent,
    diagnostics,
    control,
    primary,
    emit(value: EntityState) {
      listen?.([value], []);
    },
    remove(id: string, permanent = true) {
      listen?.([], [{ id, permanent }]);
    },
    dispatch(run: (event: Sent) => Promise<void>) {
      dispatch = run;
    },
    start() {
      bridge.reconcile(primary.authority);
    },
    effect(effect: PendingPluginEffect) {
      pendingEffect = effect;
    },
    events(hook: PluginHook) {
      return sent.filter((event) => event.hook === hook);
    },
    async close() {
      primary.abort();
      await bridge.close();
      await db.close();
    },
  };
}
function fence(event: Sent): OccurrenceFence {
  return {
    source: event.authority.source,
    pluginId: event.authority.pluginId,
    controlId: String(event.payload.controlID),
    controlRevision: Number(event.payload.controlRevision),
    policyRevision: 0,
    sessionID: event.sessionID,
    terminal: Number(event.payload.terminal),
    ownerGeneration: event.authority.generation,
  };
}
function token(event: Sent): string {
  return String(event.payload.occurrenceToken);
}

test("supervision predicates require exact live outcome and settlement, not lamps or shell exits", () => {
  assert(liveRunEnded(state()));
  assert(settledOccurrence(state()));
  assert(hasNoPendingActivity(state()));
  assert(!liveRunEnded(state(10, {}, { terminalOrigin: "historical" })));
  assert(
    liveRunEnded(
      state(10, {}, {
        terminalOrigin: "historical",
        terminalObservedLive: true,
      }),
    ),
  );
  assert(!liveRunEnded(state(10, {}, { outcome: undefined })));
  assert(!liveRunEnded(state(10, { work: true })));
  assert(!liveRunEnded(state(0)));
  assert(
    !hasNoPendingActivity(state(10, { nativePendingPermissions: undefined })),
  );
  assert(!hasNoPendingActivity(state(10, { descendants: counts })));
  assert(
    !settledOccurrence(
      state(10, {
        settlement: { id: 11, outcome: "succeeded", live: true, unseen: false },
      }),
    ),
  );
  assert(
    !settledOccurrence(
      state(10, {
        settlement: {
          id: 10,
          outcome: "succeeded",
          live: false,
          unseen: false,
        },
      }),
    ),
  );
  assert(
    !settledOccurrence(
      state(10, {
        settlement: { id: 10, outcome: "failed", live: true, unseen: false },
      }),
    ),
  );
  assert(!settledOccurrence(state(10, { permissionSlotHeld: true })));
});

test("supersededLiveRunEnded requires live outcome and work with a proven successor start", () => {
  const successor = state(10, { work: true }, { runStartedAt: 10 });
  assert(supersededLiveRunEnded(successor));
  assert(supersededLiveRunEnded({ ...successor, runStartedAt: 11 }));
  assert(supersededLiveRunEnded({
    ...successor,
    terminalOrigin: "historical",
    terminalObservedLive: true,
  }));
  for (
    const value of [
      state(0, { work: true }, { runStartedAt: 10 }),
      state(10, { work: true }),
      state(10, { work: true }, { runStartedAt: 9 }),
      state(10, { work: false }, { runStartedAt: 10 }),
      { ...successor, terminalOrigin: "historical" as const },
      { ...successor, outcome: undefined },
      { ...successor, evidence: undefined },
      { ...successor, kind: "project" as const },
    ]
  ) assertEquals(supersededLiveRunEnded(value), false);
});

test("bridge seeds retained controls synchronously without a Worker, excluding known children", async () => {
  const f = await fixture();
  try {
    f.index.upsert(metadata("child", { parentID: "s" }));
    f.control("child");
    f.control("not-hydrated", { source: "user", pluginId: "disabled" });
    f.db.write((tx) =>
      f.policy.setPolicy({
        source: "user",
        pluginId: "disabled",
        enabled: false,
        updatedAt: 1,
      }, tx)
    );
    f.bridge.refreshControls();
    assertEquals(f.bridge.retained(), ["s", "not-hydrated"]);
    assertEquals(f.sent, []);
    f.control("s", { enabled: false });
    f.bridge.refreshControls();
    assertEquals(f.bridge.retained(), ["not-hydrated"]);
  } finally {
    await f.close();
  }
});

test("bridge emits one live run end after enrichment, then waits for exact completion confirmation", async () => {
  const f = await fixture();
  try {
    f.start();
    f.emit(state(1, {}, { terminalOrigin: "historical" }));
    f.emit(state(2, {}, { outcome: undefined }));
    await f.bridge.idle();
    assertEquals(f.events("session.runEnded"), []);
    f.emit(state(3, { settlement: undefined }, {
      terminalOrigin: "historical",
      terminalObservedLive: true,
      runID: "r3",
    }));
    await f.bridge.idle();
    assertEquals(f.events("session.runEnded").map((event) => event.payload), [{
      sessionID: "s",
      terminal: 3,
      runID: "r3",
      outcome: "succeeded",
      at: 123,
    }]);
    assertEquals(f.events("session.settled"), []);
    f.emit(
      state(3, {}, {
        terminalOrigin: "historical",
        terminalObservedLive: true,
        runID: "r3",
      }),
    );
    f.emit(
      state(3, {}, {
        terminalOrigin: "historical",
        terminalObservedLive: true,
        runID: "r3",
      }),
    );
    await f.bridge.idle();
    assertEquals(f.events("session.runEnded").length, 1);
    assertEquals(f.events("session.settled").length, 1);
    assertEquals(f.bridge.recentOccurrences("s"), [{
      terminal: 3,
      runID: "r3",
      outcome: "succeeded",
      at: 123,
    }]);
  } finally {
    await f.close();
  }
});

for (const outcome of ["failed", "interrupted"] as const) {
  test(`bridge records ${outcome} run ends but never settles them`, async () => {
    const f = await fixture();
    try {
      f.start();
      f.emit(state(10, {}, { outcome }));
      await f.bridge.idle();
      assertEquals(
        f.events("session.runEnded").map((event) => event.payload.outcome),
        [outcome],
      );
      f.emit(state()); // Same terminal cannot be rehabilitated by enrichment.
      await f.bridge.idle();
      assertEquals(f.events("session.settled"), []);
    } finally {
      await f.close();
    }
  });
}

const blockers: Record<string, Partial<NonNullable<EntityState["evidence"]>>> =
  {
    "own native permission hidden by policy": { nativePendingPermissions: 1 },
    "own question": { questions: 1 },
    "working descendant behind a blocked lamp": {
      descendants: { ...counts, blocked: 1, activeWork: 1, pendingInputs: 0 },
    },
    "descendant native input before display grace": {
      descendants: { ...counts, activeWork: 0, pendingInputs: 1 },
    },
  };
for (const [label, evidence] of Object.entries(blockers)) {
  test(`bridge permanently retires a run ending with ${label}`, async () => {
    const f = await fixture();
    try {
      f.start();
      f.emit(state(10, evidence));
      f.emit(state());
      await f.bridge.idle();
      assertEquals(f.events("session.runEnded").length, 1);
      assertEquals(f.events("session.settled"), []);
      f.emit(state(20));
      await f.bridge.idle();
      assertEquals(
        f.events("session.settled").map((event) => event.payload.terminal),
        [20],
      );
    } finally {
      await f.close();
    }
  });
}

test("unseen failed helper lamps and standalone PTYs do not disqualify an otherwise settled root", async () => {
  const f = await fixture();
  try {
    f.start();
    f.emit(
      state(10, {
        descendants: {
          ...counts,
          blocked: 1,
          unseen: 1,
          activeWork: 0,
          pendingInputs: 0,
        },
      }, { dependencies: 2 }),
    );
    await f.bridge.idle();
    assertEquals(f.events("session.settled").length, 1);
    const event = f.events("session.settled")[0];
    assert(f.bridge.validateOccurrence(token(event), fence(event)));
  } finally {
    await f.close();
  }
});

test("work evidence before runEnded does not retire the new terminal", async () => {
  const f = await fixture();
  try {
    f.start();
    f.emit(state(10, { work: true, settlement: undefined }));
    await f.bridge.idle();
    assertEquals(f.events("session.runEnded"), []);
    assertEquals(f.events("session.settled"), []);
    f.emit(state(10, { settlement: undefined }));
    await f.bridge.idle();
    assertEquals(f.events("session.runEnded").length, 1);
    assertEquals(f.events("session.settled"), []);
    f.emit(state(10));
    await f.bridge.idle();
    const event = f.events("session.settled")[0];
    assert(event);
    assert(f.bridge.validateOccurrence(token(event), fence(event)));
  } finally {
    await f.close();
  }
});

for (const runStartedAt of [10, 11]) {
  test(`superseded live terminal with successor at ${runStartedAt} emits once and never settles`, async () => {
    const f = await fixture();
    try {
      f.start();
      f.emit(
        state(10, { work: true, settlement: undefined }, { runStartedAt }),
      );
      await f.bridge.idle();
      assertEquals(
        f.events("session.runEnded").map((event) => event.payload.terminal),
        [10],
      );
      f.emit(state(10));
      await f.bridge.idle();
      assertEquals(f.events("session.runEnded").length, 1);
      assertEquals(f.events("session.settled"), []);
      f.emit(state(20));
      await f.bridge.idle();
      assertEquals(
        f.events("session.settled").map((event) => event.payload.terminal),
        [20],
      );
    } finally {
      await f.close();
    }
  });
}

test("work resuming after runEnded permanently retires that terminal", async () => {
  const f = await fixture();
  try {
    f.start();
    f.emit(state(10, { settlement: undefined }));
    await f.bridge.idle();
    assertEquals(f.events("session.runEnded").length, 1);
    f.emit(state(10, { work: true, settlement: undefined }));
    f.emit(state(10));
    await f.bridge.idle();
    assertEquals(f.events("session.runEnded").length, 1);
    assertEquals(f.events("session.settled"), []);
    f.emit(state(20));
    await f.bridge.idle();
    assertEquals(
      f.events("session.settled").map((event) => event.payload.terminal),
      [20],
    );
  } finally {
    await f.close();
  }
});

test("input arriving after runEnded but before confirmation permanently retires that terminal", async () => {
  const f = await fixture();
  try {
    f.start();
    f.emit(state(10, { settlement: undefined }));
    await f.bridge.idle();
    f.emit(state(10, { nativePendingPermissions: 1 }));
    f.emit(state());
    await f.bridge.idle();
    assertEquals(f.events("session.settled"), []);
  } finally {
    await f.close();
  }
});

for (const reason of ["prompt", "abort"] as const) {
  test(`bridge invalidates a dispatched occurrence immediately on ${reason}`, async () => {
    const f = await fixture();
    try {
      f.start();
      f.emit(state());
      await f.bridge.idle();
      const event = f.events("session.settled")[0];
      assert(f.bridge.validateOccurrence(token(event), fence(event)));
      f.bridge.invalidate("s", reason);
      assert(!f.bridge.validateOccurrence(token(event), fence(event)));
      f.emit(state());
      await f.bridge.idle();
      assertEquals(f.events("session.settled").length, 1);
    } finally {
      await f.close();
    }
  });
}

test("token binding fences every identity, revision and generation field", async () => {
  const f = await fixture();
  try {
    f.start();
    f.emit(state());
    await f.bridge.idle();
    const event = f.events("session.settled")[0], binding = fence(event);
    assert(f.bridge.validateOccurrence(token(event), binding));
    for (const [key, value] of Object.entries(binding)) {
      const changed = {
        ...binding,
        [key]: typeof value === "number" ? value + 1 : `${value}x`,
      };
      assert(!f.bridge.validateOccurrence(token(event), changed));
    }
    assert(!f.bridge.validateOccurrence("invented", binding));
    f.control("s"); // Even without a change callback, the DB revision fences.
    assert(!f.bridge.validateOccurrence(token(event), binding));
  } finally {
    await f.close();
  }
});

for (
  const event of [
    "work",
    "input",
    "descendant",
    "terminal",
    "archive",
    "owner",
    "delete",
    "off",
    "policy",
    "override",
  ] as const
) {
  test(`token is synchronously invalidated on actual ${event} evidence`, async () => {
    const f = await fixture();
    try {
      f.start();
      f.emit(state());
      await f.bridge.idle();
      const settled = f.events("session.settled")[0], binding = fence(settled);
      assert(f.bridge.validateOccurrence(token(settled), binding));
      switch (event) {
        case "work":
          f.emit(state(10, { work: true }));
          break;
        case "input":
          f.emit(state(10, { questions: 1 }));
          break;
        case "descendant":
          f.emit(
            state(10, {
              descendants: { ...counts, activeWork: 1, pendingInputs: 0 },
            }),
          );
          break;
        case "terminal":
          f.emit(state(11));
          break;
        case "archive":
          f.index.upsert(metadata("s", { archived: true }));
          break;
        case "owner":
          f.index.upsert(metadata("s", { owner: "another" }));
          break;
        case "delete":
          f.remove("s");
          break;
        case "off":
          f.bridge.controlChanged(f.control("s", { enabled: false }));
          break;
        case "policy":
          f.db.write((tx) =>
            f.policy.setPolicy({
              source: "builtin",
              pluginId: "example",
              enabled: false,
              updatedAt: 2,
            }, tx)
          );
          break;
        case "override":
          f.db.write((tx) =>
            f.policy.setPolicy({
              source: "user",
              pluginId: "example",
              enabled: true,
              updatedAt: 2,
            }, tx)
          );
          break;
      }
      assert(!f.bridge.validateOccurrence(token(settled), binding));
      await f.bridge.idle();
    } finally {
      await f.close();
    }
  });
}

test("coalesced queue preserves ordered live ends and mints tokens only at dispatch on the recovered owner", async () => {
  const f = await fixture();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  try {
    f.dispatch((event) => {
      if (
        event.authority.generation === 1 && event.hook === "session.reconcile"
      ) {
        entered.resolve();
        return gate.promise;
      }
      return Promise.resolve();
    });
    f.start();
    await entered.promise;
    for (const terminal of [10, 20, 30]) {
      f.emit(state(terminal));
      f.emit(state(terminal));
    }
    assertEquals(f.events("session.settled"), []);
    assertEquals(f.bridge.recentOccurrences("s").map((item) => item.terminal), [
      10,
      20,
      30,
    ]);
    f.primary.abort();
    const recovered = owner(2);
    f.bridge.reconcile(recovered.authority);
    gate.resolve();
    await f.bridge.idle();
    assertEquals(
      f.events("session.runEnded").map((event) => event.payload.terminal),
      [10, 20, 30],
    );
    const event = f.events("session.settled")[0];
    assertEquals(event.authority.generation, 2);
    assertEquals(event.payload.terminal, 30);
    assert(f.bridge.validateOccurrence(token(event), fence(event)));
    recovered.abort();
    assert(!f.bridge.validateOccurrence(token(event), fence(event)));
  } finally {
    gate.resolve();
    await f.close();
  }
});

test("a slow plugin/session is serialized without blocking another session or plugin", async () => {
  const f = await fixture(),
    gate = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  try {
    f.index.upsert(metadata("t"));
    f.control("t");
    f.control("s", { source: "user", pluginId: "other" });
    f.db.write((tx) =>
      f.policy.setPolicy({
        source: "user",
        pluginId: "other",
        enabled: true,
        updatedAt: 1,
      }, tx)
    );
    f.bridge.refreshControls();
    const other = owner(1, "user", "other");
    f.dispatch((event) => {
      if (
        event.sessionID === "s" && event.authority.source === "builtin" &&
        event.hook === "session.runEnded"
      ) {
        entered.resolve();
        return gate.promise;
      }
      return Promise.resolve();
    });
    f.start();
    f.bridge.reconcile(other.authority);
    f.emit(state());
    f.emit(state(10, {}, { id: "t" }));
    await entered.promise;
    // Both unrelated queues can finish while this one callback is held.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assertEquals(
      f.events("session.settled").map((
        event,
      ) => [event.authority.pluginId, event.sessionID]).sort(),
      [["example", "t"], ["other", "s"]],
    );
    f.bridge.controlChanged(f.control("s", { enabled: false }));
    f.bridge.promptResolved("builtin", "example", {
      sessionID: "s",
      terminal: 10,
      occurrenceKey: "10",
      state: "withdrawn",
      at: 124,
    });
    assertEquals(f.events("control.changed"), []);
    gate.resolve();
    await f.bridge.idle();
    const hooks = f.sent.filter((event) =>
      event.sessionID === "s" && event.authority.source === "builtin"
    ).map((event) => event.hook);
    assertEquals(hooks, [
      "session.reconcile",
      "session.runEnded",
      "control.changed",
      "prompt.resolved",
    ]);
    other.abort();
  } finally {
    gate.resolve();
    await f.close();
  }
});

test("overlapping control changes preserve each control's final state while a callback is in flight", async () => {
  const f = await fixture();
  const gate = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  try {
    f.control("s", { controlId: "second" });
    f.bridge.refreshControls();
    f.dispatch((event) => {
      if (event.hook === "session.reconcile") {
        entered.resolve();
        return gate.promise;
      }
      return Promise.resolve();
    });
    f.start();
    await entered.promise;
    f.bridge.controlChanged(f.control("s", { enabled: false }));
    f.bridge.controlChanged(
      f.control("s", { controlId: "second", enabled: false }),
    );
    assertEquals(f.events("control.changed"), []);
    gate.resolve();
    await f.bridge.idle();
    assertEquals(
      f.events("control.changed").map(({ payload }) => [
        payload.controlID,
        payload.on,
      ]),
      [["watch", false], ["second", false]],
    );
    assertEquals(f.bridge.retained(), []);
  } finally {
    gate.resolve();
    await f.close();
  }
});

test("same-owner notifications arriving in the drain completion gap are rescheduled", async () => {
  const f = await fixture();
  try {
    f.start();
    await f.bridge.idle();
    f.dispatch((event) => {
      if (event.hook === "control.changed") {
        // Resume #send and #drain before delivering this independent receipt,
        // but before the scheduled work's catch/finally clears lane.running.
        queueMicrotask(() =>
          queueMicrotask(() =>
            queueMicrotask(() =>
              f.bridge.promptResolved("builtin", "example", {
                sessionID: "s",
                terminal: 10,
                occurrenceKey: "late",
                state: "withdrawn",
                at: 124,
              })
            )
          )
        );
      }
      return Promise.resolve();
    });
    f.bridge.controlChanged(f.control("s", { enabled: false }));
    await f.bridge.idle();
    assertEquals(
      f.events("prompt.resolved").map(({ payload }) => payload.occurrenceKey),
      ["late"],
    );
    assertEquals(f.diagnostics, []);
  } finally {
    await f.close();
  }
});

test("unavailable plugins retain Off and resolution notifications after the final control is disabled", async () => {
  const f = await fixture();
  const other = owner(1, "builtin", "other");
  try {
    f.control("s", { pluginId: "other" });
    f.bridge.refreshControls();
    f.bridge.controlChanged(f.control("s", { enabled: false }));
    f.bridge.promptResolved("builtin", "example", {
      sessionID: "s",
      terminal: 10,
      occurrenceKey: "queued",
      state: "withdrawn",
      at: 124,
    });
    f.bridge.controlChanged(
      f.control("s", { pluginId: "other", enabled: false }),
    );
    assertEquals(f.bridge.retained(), []);
    assertEquals(f.sent, []);
    f.start();
    f.bridge.reconcile(other.authority);
    await f.bridge.idle();
    assertEquals(
      f.events("control.changed").map(({ authority, payload }) => [
        authority.pluginId,
        payload.on,
      ]).sort(),
      [["example", false], ["other", false]],
    );
    assertEquals(
      f.events("prompt.resolved").map(({ payload }) => payload.occurrenceKey),
      ["queued"],
    );
    assertEquals(f.events("session.reconcile"), []);
    assertEquals(f.diagnostics, []);
  } finally {
    other.abort();
    await f.close();
  }
});

test("permanent removal during reconciliation prevents dispatch from its captured watch", async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    f.dispatch((event) => {
      if (event.hook === "session.reconcile") {
        entered.resolve();
        return release.promise;
      }
      return Promise.resolve();
    });
    f.emit(state());
    f.start();
    await entered.promise;
    f.remove("s");
    release.resolve();
    await f.bridge.idle();
    assertEquals(f.events("session.runEnded"), []);
    assertEquals(f.events("session.settled"), []);
    assertEquals(f.diagnostics, []);
  } finally {
    release.resolve();
    await f.close();
  }
});

test("permanent removal guard survives bridge recovery without retaining deleted watches", async () => {
  const f = await fixture();
  try {
    f.remove("s", false);
    assertEquals(f.bridge.removed("s"), false);
    f.remove("s");
    await f.bridge.close();
    const recovered = new SupervisionBridge(f.bridge.options);
    try {
      assertEquals(recovered.retained(), []);
      assertEquals(recovered.removed("s"), true);
      assertEquals(recovered.removed("unknown"), false);
    } finally {
      await recovered.close();
    }
  } finally {
    await f.close();
  }
});

test("a terminal arriving during a slow runEnded is dispatched before its own settled event", async () => {
  const f = await fixture(),
    gate = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  try {
    f.dispatch((event) => {
      if (event.hook === "session.runEnded" && event.payload.terminal === 10) {
        entered.resolve();
        return gate.promise;
      }
      return Promise.resolve();
    });
    f.start();
    f.emit(state(10));
    await entered.promise;
    f.emit(state(20));
    gate.resolve();
    await f.bridge.idle();
    assertEquals(
      f.sent.filter((event) => event.hook !== "session.reconcile").map((
        event,
      ) => [event.hook, event.payload.terminal]),
      [
        ["session.runEnded", 10],
        ["session.runEnded", 20],
        ["session.settled", 20],
      ],
    );
  } finally {
    gate.resolve();
    await f.close();
  }
});

test("reconciliation carries durable effect facts from the ledger port without interpreting an occurrence key", async () => {
  const f = await fixture();
  try {
    const pendingEffect: PendingPluginEffect = {
      terminal: 10,
      occurrenceKey: "opaque",
      state: "delivered",
      proposedAt: 12,
      settledAt: 13,
    };
    f.effect(pendingEffect);
    f.start();
    await f.bridge.idle();
    assertEquals(
      f.events("session.reconcile")[0].payload.pendingEffect,
      pendingEffect,
    );
  } finally {
    await f.close();
  }
});

test("shutdown joins an in-flight lane even after permanent deletion removes that lane", async () => {
  const f = await fixture(),
    gate = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  try {
    f.dispatch((event) => {
      if (event.hook === "session.runEnded") {
        entered.resolve();
        return gate.promise;
      }
      return Promise.resolve();
    });
    f.start();
    f.emit(state());
    await entered.promise;
    f.remove("s");
    let closed = false;
    const closing = f.bridge.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    assertEquals(closed, false);
    gate.resolve();
    await closing;
    assertEquals(closed, true);
    assertEquals(f.events("session.settled"), []);
  } finally {
    gate.resolve();
    await f.close();
  }
});

test("recent occurrence history is bounded and pruned or replayed terminals never become fresh run ends", async () => {
  const f = await fixture();
  try {
    for (let i = 1; i <= 30; i++) f.emit(state(i));
    assertEquals(f.bridge.recentOccurrences("s").length, 16);
    assertEquals(
      f.bridge.recentOccurrences("s").map((item) => item.terminal),
      Array.from({ length: 16 }, (_, i) => i + 15),
    );
    f.start();
    await f.bridge.idle();
    assertEquals(f.events("session.runEnded").length, 16);
    f.emit(state(1));
    f.emit(state(30));
    await f.bridge.idle();
    assertEquals(f.events("session.runEnded").length, 16);
  } finally {
    await f.close();
  }
});

test("control baseline excludes an already idle stop, including after Off/On", async () => {
  const f = await fixture();
  try {
    f.bridge.controlChanged(f.control("s", { baselineTerminal: 10 }));
    f.start();
    f.emit(state(10));
    await f.bridge.idle();
    assertEquals(f.events("session.settled"), []);
    f.emit(state(20));
    await f.bridge.idle();
    assertEquals(f.events("session.settled").length, 1);
    f.bridge.controlChanged(
      f.control("s", { enabled: false, baselineTerminal: 20 }),
    );
    f.bridge.controlChanged(f.control("s", { baselineTerminal: 20 }));
    f.emit(state(20));
    await f.bridge.idle();
    assertEquals(f.events("session.settled").length, 1);
    f.emit(state(30));
    await f.bridge.idle();
    assertEquals(
      f.events("session.settled").map((event) => event.payload.terminal),
      [20, 30],
    );
  } finally {
    await f.close();
  }
});

test("Off to On lane reuse advances past occurrences below the new baseline", async () => {
  const f = await fixture();
  try {
    f.control("s", { pluginId: "other" });
    f.bridge.refreshControls();
    f.start();
    f.emit(state(10));
    await f.bridge.idle();
    f.bridge.controlChanged(
      f.control("s", { enabled: false, baselineTerminal: 10 }),
    );
    await f.bridge.idle();
    f.emit(state(20));
    await f.bridge.idle();
    f.bridge.controlChanged(f.control("s", { baselineTerminal: 20 }));
    await f.bridge.idle();
    assertEquals(
      f.events("session.runEnded").map((event) => event.payload.terminal),
      [10],
    );
    f.emit(state(30));
    await f.bridge.idle();
    assertEquals(
      f.events("session.runEnded").map((event) => event.payload.terminal),
      [10, 30],
    );
    assertEquals(
      f.events("session.settled").map((event) => event.payload.terminal),
      [10, 30],
    );
  } finally {
    await f.close();
  }
});

test("permanent removal cleans all plugin state even disabled or down; eviction never deletes durable rows", async () => {
  const f = await fixture();
  try {
    const id = "s%_";
    f.control(id, { source: "user", pluginId: "down", enabled: false });
    const namespaces = [
      "otk-plugin:builtin:example",
      "otk-plugin:user:down",
      "otk-plugin:user:uninstalled",
    ];
    for (const namespace of namespaces) {
      f.storage.scope(namespace).set(`session:${id}:record`, "{}");
      f.storage.scope(namespace).set(`session:${id}:extra`, "{}");
      f.storage.scope(namespace).set(`session:${id}x:record`, "keep");
    }
    f.storage.scope("instance:harness").set(`session:${id}:record`, "keep");
    f.storage.scope("otk-plugin:").set(`session:${id}:record`, "{}");
    f.storage.scope("otk-plugin;").set(`session:${id}:record`, "keep");
    f.remove(id, false);
    assertEquals(f.policy.controls(id).length, 1);
    assertEquals(
      f.storage.scope(namespaces[0]).get(`session:${id}:record`),
      "{}",
    );
    f.remove(id, true);
    assertEquals(f.policy.controls(id), []);
    for (const namespace of namespaces) {
      assertEquals(
        f.storage.scope(namespace).get(`session:${id}:record`),
        undefined,
      );
      assertEquals(
        f.storage.scope(namespace).get(`session:${id}:extra`),
        undefined,
      );
      assertEquals(
        f.storage.scope(namespace).get(`session:${id}x:record`),
        "keep",
      );
    }
    assertEquals(
      f.storage.scope("otk-plugin:").get(`session:${id}:record`),
      undefined,
    );
    assertEquals(
      f.storage.scope("otk-plugin;").get(`session:${id}:record`),
      "keep",
    );
    assertEquals(
      f.storage.scope("instance:harness").get(`session:${id}:record`),
      "keep",
    );
    f.storage.scope(namespaces[0]).set("session:s:record", "{}");
    f.index.applyDigest({
      id: "s",
      revision: 1,
      summary: { state: "ready", revision: 1 },
      turns: { upsert: {}, remove: [] },
      deleted: { at: 2, how: "provider" },
    });
    assertEquals(f.policy.controls("s"), []);
    assertEquals(f.bridge.retained(), []);
    assertEquals(
      f.storage.scope(namespaces[0]).get("session:s:record"),
      undefined,
    );
    assertEquals(f.sent, []);
  } finally {
    await f.close();
  }
});

test("bridge teardown unsubscribes and revokes tokens before joining callbacks", async () => {
  const f = await fixture();
  try {
    f.start();
    f.emit(state());
    await f.bridge.idle();
    const event = f.events("session.settled")[0];
    await f.bridge.close();
    assert(!f.bridge.validateOccurrence(token(event), fence(event)));
    f.emit(state(20));
    assertEquals(f.events("session.settled").length, 1);
    assertEquals(f.bridge.retained(), []);
  } finally {
    await f.close();
  }
});
