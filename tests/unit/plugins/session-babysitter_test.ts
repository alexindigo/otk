// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import {
  type BabysitRecord,
  COOLDOWN_MS,
  ensureRecord,
  onControlChanged,
  onPromptResolved,
  onReconcile,
  onRunEnded,
  onSessionSettled,
  PING_TEXT,
} from "../../../plugins/session-babysitter/logic.js";
import { activate } from "../../../plugins/session-babysitter/service.js";
import type {
  DecisionResult,
  PluginContext,
  PluginEvents,
  ReconcileEvent,
  RunEndedEvent,
  SettledEvent,
  StopDecision,
} from "../../../core/plugins/rpc.ts";

const sessionID = "parent", at = 100_000;
function armed(): BabysitRecord {
  return ensureRecord(null, 1, 10);
}
function pinged(): BabysitRecord {
  return { ...armed(), ping: { terminal: 11, at }, handledTerminal: 11 };
}
function settled(terminal = 11, time = at): SettledEvent {
  return {
    sessionID,
    terminal,
    at: time,
    outcome: "succeeded",
    occurrenceToken: `token:${terminal}`,
    controlOn: true,
    controlRevision: 1,
    baselineTerminal: 10,
  };
}
function ended(
  terminal: number,
  outcome: RunEndedEvent["outcome"] = "succeeded",
): RunEndedEvent {
  return { sessionID, terminal, outcome, at: at + terminal };
}
function reconcile(
  fields: Partial<ReconcileEvent> = {},
): ReconcileEvent {
  return {
    sessionID,
    controlOn: true,
    controlRevision: 1,
    baselineTerminal: 10,
    recentOccurrences: [],
    at,
    ...fields,
  };
}
function resolved(
  terminal: number,
  state: PluginEvents["prompt.resolved"]["state"] = "delivered",
  time = at,
): PluginEvents["prompt.resolved"] {
  return {
    sessionID,
    terminal,
    state,
    at: time,
    occurrenceKey: `babysit:${terminal}`,
  };
}

Deno.test("babysitter constants and record baseline/reset are exact and immutable", () => {
  assertEquals(
    PING_TEXT,
    "Are you sure it's time to stop? Should we be working on something instead of completely stopping?",
  );
  assertEquals(COOLDOWN_MS, 1_800_000);
  assertEquals(armed(), {
    schemaVersion: 1,
    controlRevision: 1,
    enabledAt: 10,
    handledTerminal: 10,
  });
  const current = Object.freeze(pinged());
  assertStrictEquals(ensureRecord(current, 1, 99), current);
  assertEquals(ensureRecord(current, 2, 20), {
    schemaVersion: 1,
    controlRevision: 2,
    enabledAt: 20,
    handledTerminal: 20,
  });
  assertEquals(
    ensureRecord(
      { ...current, schemaVersion: 0 } as unknown as BabysitRecord,
      1,
      10,
    ),
    armed(),
  );
  assertEquals(ensureRecord(null, 1, 0).enabledAt, 0);
});

Deno.test("Off -> On clears cooldown/pending/quiet and captures a new enabledAt baseline", () => {
  const old = {
    ...pinged(),
    quietTerminal: 12,
    pendingPing: { terminal: 13, at },
  };
  const event = {
    sessionID,
    controlID: "babysit",
    on: false,
    controlRevision: 2,
    baselineTerminal: 20,
    at,
  };
  const off = onControlChanged(old, event);
  assertEquals(off, {
    schemaVersion: 1,
    controlRevision: 2,
    enabledAt: 0,
    handledTerminal: 20,
  });
  const on = onControlChanged(off, {
    ...event,
    on: true,
    controlRevision: 3,
    baselineTerminal: 21,
  });
  assertEquals(on.enabledAt, 21);
  assertEquals(on.handledTerminal, 21);
  assertEquals(on.ping, undefined);
  assertEquals(on.pendingPing, undefined);
  assertEquals(on.quietTerminal, undefined);
  assertEquals(
    onSessionSettled(on, { ...settled(21), controlRevision: 3 }).shouldPing,
    false,
  );
  assert(
    onSessionSettled(on, { ...settled(22), controlRevision: 3 }).shouldPing,
  );
});

Deno.test("armed -> pending -> delivered -> next dot quiet -> following dot pings below 30 minutes", () => {
  const first = onSessionSettled(Object.freeze(armed()), settled());
  assert(first.shouldPing);
  assertEquals(first.next.pendingPing, { terminal: 11, at });
  assertEquals(first.next.ping, undefined);
  assertEquals(first.next.handledTerminal, 11);
  const promoted = onPromptResolved(first.next, resolved(11));
  assert(promoted.changed);
  assertEquals(promoted.lastPingAt, at);
  const nextDot = onRunEnded(promoted.next, ended(12));
  assert(nextDot.changed);
  const quiet = onSessionSettled(nextDot.next, settled(12, at + 100));
  assertEquals(quiet.shouldPing, false);
  assertEquals(quiet.next.quietTerminal, 12);
  assertEquals(quiet.next.handledTerminal, 12);
  const again = onSessionSettled(
    onRunEnded(quiet.next, ended(13)).next,
    settled(13, at + 200),
  );
  assert(again.shouldPing);
  assertEquals(again.next.pendingPing, { terminal: 13, at: at + 200 });
  assertEquals(
    onPromptResolved(again.next, resolved(13)).next?.quietTerminal,
    undefined,
  );
});

for (const state of ["delivered", "unknown"] as const) {
  for (const outcome of ["succeeded", "interrupted"] as const) {
    Deno.test(`late ${state} preserves a pending ${outcome} quiet turn and the following turn pings below 30 minutes`, () => {
      const pending = onSessionSettled(armed(), settled()).next;
      const quiet = onRunEnded(Object.freeze(pending), ended(12, outcome));
      assert(quiet.changed);
      assertEquals(quiet.next?.pendingQuietTerminal, 12);
      assertStrictEquals(onRunEnded(quiet.next, ended(13)).next, quiet.next);
      const promoted = onPromptResolved(quiet.next, resolved(11, state));
      assertEquals(promoted.next?.quietTerminal, 12);
      assertEquals(promoted.next?.pendingQuietTerminal, undefined);
      assertEquals(promoted.next?.pendingPing, undefined);
      assert(onSessionSettled(promoted.next, settled(13, at + 200)).shouldPing);
    });
  }
}

for (const state of ["withdrawn", "failed"] as const) {
  Deno.test(`late ${state} clears pending quiet evidence without changing the prior ping`, () => {
    const pending = {
      ...pinged(),
      pendingPing: { terminal: 13, at: at + 100 },
      pendingQuietTerminal: 14,
      quietTerminal: 12,
    };
    const result = onPromptResolved(pending, resolved(13, state));
    assertEquals(result.next?.pendingQuietTerminal, undefined);
    assertEquals(result.next?.pendingPing, undefined);
    assertEquals(result.next?.quietTerminal, 12);
    assertEquals(result.next?.ping, pending.ping);
  });
}

Deno.test("pending quiet evidence requires a newer outcome-qualified terminal and promotion never borrows old evidence", () => {
  const pending = onSessionSettled(armed(), settled()).next;
  for (const terminal of [10, 11]) {
    assertEquals(onRunEnded(pending, ended(terminal)).changed, false);
  }
  assertEquals(onRunEnded(pending, ended(12, "failed")).changed, false);
  for (const pendingQuietTerminal of [10, 11]) {
    assertEquals(
      onPromptResolved({ ...pending, pendingQuietTerminal }, resolved(11))
        .next?.quietTerminal,
      undefined,
    );
  }
});

for (const preconsumed of [false, true]) {
  for (
    const elapsed of [-1, 0, COOLDOWN_MS - 1, COOLDOWN_MS, COOLDOWN_MS + 1]
  ) {
    Deno.test(`next dot threshold: preconsumed=${preconsumed}, elapsed=${elapsed}`, () => {
      const current = {
        ...pinged(),
        ...(preconsumed ? { quietTerminal: 12 } : {}),
      };
      const result = onSessionSettled(
        Object.freeze(current),
        settled(12, at + elapsed),
      );
      assertEquals(result.shouldPing, elapsed >= COOLDOWN_MS);
      assertEquals(result.next.handledTerminal, 12);
      if (result.shouldPing) {
        assertEquals(result.next.pendingPing?.terminal, 12);
      } else {
        assertEquals(result.next.quietTerminal, 12);
        assertEquals(result.next.pendingPing, undefined);
      }
    });
  }
}

Deno.test("runEnded consumes an orange dot even with an active child or manual interruption, never a failure/shell", () => {
  for (const outcome of ["succeeded", "interrupted"] as const) {
    const first = onRunEnded(pinged(), ended(12, outcome));
    assertEquals(first.next?.quietTerminal, 12);
    assertEquals(first.next?.handledTerminal, 11);
    // No settled callback occurs while child is active, or after interruption.
    const afterReturn = onSessionSettled(first.next, settled(13, at + 100));
    assert(afterReturn.shouldPing);
  }
  for (const outcome of ["failed", undefined]) {
    const event = { ...ended(12), outcome } as RunEndedEvent;
    const current = pinged();
    assertStrictEquals(onRunEnded(current, event).next, current);
    assertEquals(onRunEnded(current, event).changed, false);
    assertEquals(
      onSessionSettled(current, settled(13, at + 100)).shouldPing,
      false,
    );
  }
  for (const current of [null, armed(), { ...pinged(), quietTerminal: 12 }]) {
    assertEquals(onRunEnded(current, ended(13)), {
      next: current,
      changed: false,
    });
  }
  for (const terminal of [10, 11]) {
    assertEquals(onRunEnded(pinged(), ended(terminal)).changed, false);
  }
});

Deno.test("settled ignores Off, non-success, baseline/handled repeats, pending, and terminals before quiet", () => {
  const current = pinged();
  for (
    const event of [
      { ...settled(12), controlOn: false },
      { ...settled(12), outcome: "interrupted" } as unknown as SettledEvent,
      { ...settled(12), outcome: "failed" } as unknown as SettledEvent,
      settled(10),
      settled(11),
    ]
  ) {
    assertStrictEquals(onSessionSettled(current, event).next, current);
    assertEquals(onSessionSettled(current, event).shouldPing, false);
  }
  const pending = { ...current, pendingPing: { terminal: 12, at } };
  assertStrictEquals(onSessionSettled(pending, settled(13)).next, pending);
  assertEquals(onSessionSettled(pending, settled(13)).shouldPing, false);
  const quiet = { ...current, quietTerminal: 15 };
  assertStrictEquals(onSessionSettled(quiet, settled(14)).next, quiet);
  const stale = onSessionSettled(current, {
    ...settled(20),
    controlRevision: 2,
    baselineTerminal: 20,
  });
  assertEquals(stale.next.enabledAt, 20);
  assertEquals(stale.shouldPing, false);
  assertEquals(onSessionSettled(null, settled(10)).shouldPing, false);
  // The slot after the quiet dot is eligible even when the clock rolled back.
  assert(onSessionSettled(quiet, settled(16, at - 100)).shouldPing);
});

for (const state of ["delivered", "unknown", "withdrawn", "failed"] as const) {
  Deno.test(`prompt resolution ${state} is terminal-correlated and preserves prior cooldown on non-delivery`, () => {
    const current = {
      ...pinged(),
      pendingPing: { terminal: 13, at: at + 100 },
      quietTerminal: 12,
    };
    const result = onPromptResolved(
      Object.freeze(current),
      resolved(13, state, at + 200),
    );
    assert(result.changed);
    assertEquals(result.next?.pendingPing, undefined);
    assertEquals(result.next?.handledTerminal, 13);
    const promoted = state === "delivered" || state === "unknown";
    assertEquals(result.next?.quietTerminal, promoted ? undefined : 12);
    assertEquals(
      result.next?.ping,
      promoted
        ? { terminal: 13, at: state === "delivered" ? at + 200 : at + 100 }
        : current.ping,
    );
    assertEquals(
      result.lastPingAt,
      promoted ? result.next?.ping?.at : undefined,
    );
    assertEquals(
      onPromptResolved(result.next, resolved(13, state)).changed,
      false,
    );
    assertEquals(onPromptResolved(current, resolved(12, state)).changed, false);
    assertEquals(onPromptResolved(null, resolved(13, state)), {
      next: null,
      changed: false,
    });
    const ahead = { ...current, handledTerminal: 20 };
    assertEquals(
      onPromptResolved(ahead, resolved(13, state)).next?.handledTerminal,
      20,
    );
  });
}

Deno.test("reconcile reconstructs missing/stale records, never decides historical stops, and Off is untouched", () => {
  const event = reconcile({ recentOccurrences: [ended(11), ended(12)] });
  assertEquals(onReconcile(null, event).next, armed());
  assert(onReconcile(null, event).changed);
  const old = pinged();
  assertEquals(
    onReconcile(old, { ...event, controlRevision: 2, baselineTerminal: 20 })
      .next,
    ensureRecord(null, 2, 20),
  );
  assertEquals(onReconcile(null, { ...event, controlOn: false }), {
    next: null,
    changed: false,
  });
  assertEquals(onReconcile(old, { ...event, controlOn: false }), {
    next: old,
    changed: false,
  });
  const same = onReconcile(old, reconcile());
  assertStrictEquals(same.next, old);
  assertEquals(same.changed, false);
  const alreadyPromoted = onReconcile(
    old,
    reconcile({
      pendingEffect: {
        terminal: 11,
        occurrenceKey: "babysit:11",
        state: "delivered",
        proposedAt: at,
      },
    }),
  );
  assertStrictEquals(alreadyPromoted.next, old);
  assertEquals(alreadyPromoted.changed, false);
});

for (
  const state of [
    "admitted",
    "delivered",
    "unknown",
    "withdrawn",
    "failed",
  ] as const
) {
  Deno.test(`reconcile ${state} resolves pending first then walks ordered occurrences without advancing handledTerminal`, () => {
    const current = {
      ...pinged(),
      pendingPing: { terminal: 13, at: at + 100 },
      quietTerminal: 12,
    };
    const result = onReconcile(
      Object.freeze(current),
      reconcile({
        pendingEffect: {
          terminal: 13,
          occurrenceKey: "babysit:13",
          state,
          proposedAt: at + 100,
          settledAt: at + 200,
        },
        recentOccurrences: [
          ended(10),
          ended(11),
          ended(13),
          ended(14, "failed"),
          { ...ended(15), outcome: undefined } as unknown as RunEndedEvent,
          ended(16, "interrupted"),
          ended(17),
        ],
      }),
    );
    assertEquals(result.next?.handledTerminal, 11);
    assertEquals(
      result.next?.pendingPing,
      state === "admitted" ? current.pendingPing : undefined,
    );
    const promoted = state === "delivered" || state === "unknown";
    assertEquals(result.next?.quietTerminal, promoted ? 16 : 12);
    assertEquals(
      result.lastPingAt,
      promoted ? state === "delivered" ? at + 200 : at + 100 : undefined,
    );
  });
}

Deno.test("reconcile leaves admitted/unmatched effects pending and preserves queued settled eligibility", () => {
  const result = onReconcile(
    pinged(),
    reconcile({
      pendingEffect: {
        terminal: 99,
        occurrenceKey: "x",
        state: "delivered",
        proposedAt: at,
      },
      recentOccurrences: [ended(12, "failed"), ended(13), ended(14)],
    }),
  );
  assertEquals(result.next?.handledTerminal, 11);
  assertEquals(result.next?.quietTerminal, 13);
  assertEquals(
    onSessionSettled(result.next, settled(13, at + 100)).shouldPing,
    false,
  );
  assert(onSessionSettled(result.next, settled(14, at + 200)).shouldPing);
  const pending = { ...armed(), pendingPing: { terminal: 11, at } };
  const promoted = onReconcile(
    pending,
    reconcile({
      pendingEffect: {
        terminal: 11,
        occurrenceKey: "babysit:11",
        state: "unknown",
        proposedAt: at,
      },
    }),
  );
  assertEquals(promoted.next?.handledTerminal, 10);
  assertEquals(promoted.lastPingAt, at);
  for (const elapsed of [100, COOLDOWN_MS, COOLDOWN_MS + 1]) {
    assertStrictEquals(
      onSessionSettled(promoted.next, settled(11, at + elapsed)).next,
      promoted.next,
    );
    assertEquals(
      onSessionSettled(promoted.next, settled(11, at + elapsed)).shouldPing,
      false,
    );
  }
});

function serviceFixture() {
  function unusedPluginAPI(): never {
    throw new Error("Babysitter must not use request handlers or shared data");
  }
  const handlers = new Map<string, (event: never) => void | Promise<void>>();
  let record: { value: unknown; revision: number } | null = null;
  const decisions: StopDecision[] = [], warnings: string[] = [];
  const tooltips: ({ lastPingAt?: number } | null)[] = [];
  let refusal: DecisionResult | undefined, conflict = false;
  let transientSets = 0, transientDecisions = 0;
  let concurrent: (() => BabysitRecord) | undefined;
  let sets = 0;
  const ctx: PluginContext = {
    pluginId: "session-babysitter",
    source: "builtin",
    renderers: { register: unusedPluginAPI },
    panel: { handle: unusedPluginAPI },
    tools: { register: unusedPluginAPI },
    data: {
      global: {
        get: unusedPluginAPI,
        set: unusedPluginAPI,
        delete: unusedPluginAPI,
        list: unusedPluginAPI,
        batch: unusedPluginAPI,
      },
      project: unusedPluginAPI,
      task: unusedPluginAPI,
    },
    hooks: {
      on(name, handler) {
        handlers.set(name, handler as (event: never) => void | Promise<void>);
        return () => {
          handlers.delete(name);
        };
      },
    },
    sessionData: {
      get: () => Promise.resolve(record),
      set(_id, value, options) {
        sets++;
        if (transientSets > 0) {
          transientSets--;
          record = {
            value: concurrent?.() ?? record?.value,
            revision: (record?.revision ?? 0) + 1,
          };
          return Promise.resolve({ ok: false, code: "conflict" });
        }
        if (conflict || (record?.revision ?? 0) !== options?.expectedRevision) {
          return Promise.resolve({ ok: false, code: "conflict" });
        }
        record = { value, revision: (record?.revision ?? 0) + 1 };
        return Promise.resolve({ ok: true, revision: record.revision });
      },
    },
    actions: {
      commitStopDecision(input) {
        decisions.push(input);
        if (transientDecisions > 0) {
          transientDecisions--;
          record = {
            value: concurrent?.() ?? record?.value,
            revision: (record?.revision ?? 0) + 1,
          };
          return Promise.resolve({
            ok: false,
            code: "conflict",
            message: "concurrent write",
          });
        }
        if (refusal) return Promise.resolve(refusal);
        assertEquals(input.expectedRevision, record?.revision ?? 0);
        record = {
          value: input.statePatch,
          revision: (record?.revision ?? 0) + 1,
        };
        return Promise.resolve({ ok: true, revision: record.revision });
      },
    },
    controls: {
      setTooltipMeta(_control, _id, meta) {
        tooltips.push(meta);
        return Promise.resolve();
      },
    },
    diagnostics: {
      warn(message) {
        warnings.push(message);
        return Promise.resolve();
      },
    },
    timers: { setTimeout: () => () => {}, setInterval: () => () => {} },
    register() {},
  };
  activate(ctx);
  return {
    decisions,
    warnings,
    tooltips,
    record: () => record?.value as BabysitRecord | undefined,
    sets: () => sets,
    conflict() {
      conflict = true;
    },
    race(sets: number, decisions: number, next: () => BabysitRecord) {
      transientSets = sets;
      transientDecisions = decisions;
      concurrent = next;
    },
    refuse(code: Exclude<DecisionResult, { ok: true }>["code"]) {
      refusal = { ok: false, code, message: "refused" };
    },
    async emit<K extends keyof PluginEvents>(name: K, event: PluginEvents[K]) {
      const handler = handlers.get(name);
      assert(handler);
      await handler(event as never);
    },
  };
}

Deno.test("service persists via CAS/atomic decision, promotes delivered/unknown tooltip, and clears on Off/reset", async () => {
  for (const state of ["delivered", "unknown"] as const) {
    const f = serviceFixture();
    await f.emit("control.changed", {
      sessionID,
      controlID: "other",
      on: true,
      controlRevision: 1,
      baselineTerminal: 10,
      at,
    });
    assertEquals(f.sets(), 0);
    await f.emit("session.reconcile", reconcile());
    assertEquals(f.tooltips.at(-1), null);
    await f.emit("session.settled", settled());
    assertEquals(f.decisions[0].prompt, { text: PING_TEXT });
    assertEquals(f.record()?.ping, undefined);
    await f.emit("prompt.resolved", resolved(11, state, at + 100));
    assertEquals(f.tooltips.at(-1), {
      lastPingAt: state === "delivered" ? at + 100 : at,
    });
    await f.emit("session.reconcile", reconcile());
    assertEquals(f.tooltips.at(-1)?.lastPingAt, f.record()?.ping?.at);
    await f.emit("session.runEnded", ended(12));
    await f.emit("session.settled", settled(12, at + 200));
    assertEquals(f.decisions.at(-1)?.prompt, undefined);
    await f.emit("control.changed", {
      sessionID,
      controlID: "babysit",
      on: false,
      controlRevision: 2,
      baselineTerminal: 12,
      at,
    });
    assertEquals(f.tooltips.at(-1), null);
    assertEquals(f.record()?.ping, undefined);
    await f.emit("prompt.resolved", resolved(11, state));
    assertEquals(f.record()?.ping, undefined);
  }
});

for (
  const code of [
    "stale",
    "conflict",
    "selection-unknown",
    "unauthorized",
    "rejected",
  ] as const
) {
  Deno.test(`service ${code} never marks a refused decision as pinged and retries only bounded conflicts`, async () => {
    const f = serviceFixture();
    await f.emit("session.reconcile", reconcile());
    f.refuse(code);
    await f.emit("session.settled", settled());
    assertEquals(f.record(), armed());
    assertEquals(f.decisions.length, code === "conflict" ? 3 : 1);
    assertEquals(f.warnings, [`Babysitter decision refused: ${code}`]);
    assertEquals(f.tooltips, [null]);
  });
}

Deno.test("service CAS conflict diagnoses without overwriting newer state or setting false tooltip", async () => {
  const f = serviceFixture();
  f.conflict();
  await f.emit("session.reconcile", reconcile());
  assertEquals(f.sets(), 3);
  assertEquals(f.tooltips, []);
  assertEquals(f.record(), undefined);
  assertEquals(f.warnings, ["Babysitter state conflict"]);
});

for (
  const hook of [
    "control.changed",
    "session.runEnded",
    "prompt.resolved",
    "session.reconcile",
  ] as const
) {
  Deno.test(`service ${hook} retries CAS against fresh state and revisions`, async () => {
    const f = serviceFixture();
    await f.emit("session.reconcile", reconcile());
    await f.emit("session.settled", settled());
    const pending = f.record()!;
    const before = f.sets();
    f.race(2, 0, () => ({ ...pending, pendingQuietTerminal: 12 }));
    switch (hook) {
      case "control.changed":
        await f.emit(hook, {
          sessionID,
          controlID: "babysit",
          on: false,
          controlRevision: 2,
          baselineTerminal: 13,
          at,
        });
        assertEquals(f.record()?.controlRevision, 2);
        assertEquals(f.tooltips.at(-1), null);
        break;
      case "session.runEnded":
        await f.emit(hook, ended(13));
        // A concurrent earlier end already consumed the quiet turn.
        assertEquals(f.record()?.pendingQuietTerminal, 12);
        assertEquals(f.sets(), before + 1);
        break;
      case "prompt.resolved":
        await f.emit(hook, resolved(11));
        assertEquals(f.record()?.quietTerminal, 12);
        assertEquals(f.tooltips.at(-1), { lastPingAt: at });
        break;
      case "session.reconcile":
        await f.emit(
          hook,
          reconcile({
            pendingEffect: {
              terminal: 11,
              occurrenceKey: "babysit:11",
              state: "delivered",
              proposedAt: at,
            },
          }),
        );
        assertEquals(f.record()?.quietTerminal, 12);
        assertEquals(f.tooltips.at(-1), { lastPingAt: at });
        break;
    }
    if (hook !== "session.runEnded") assertEquals(f.sets(), before + 3);
    assertEquals(f.warnings, []);
  });
}

Deno.test("service decision CAS retry recomputes pendingPing rather than sending a duplicate prompt", async () => {
  const f = serviceFixture();
  await f.emit("session.reconcile", reconcile());
  f.race(0, 2, () => onSessionSettled(armed(), settled()).next);
  await f.emit("session.settled", settled());
  assertEquals(f.decisions.map((decision) => decision.expectedRevision), [
    1,
    2,
    3,
  ]);
  assertEquals(f.decisions.map((decision) => decision.prompt), [
    { text: PING_TEXT },
    undefined,
    undefined,
  ]);
  assertEquals(f.record()?.pendingPing, { terminal: 11, at });
  assertEquals(f.warnings, []);
});

Deno.test("service runEnded recovers on the third CAS attempt without losing concurrent fields", async () => {
  const f = serviceFixture();
  await f.emit("session.reconcile", reconcile());
  await f.emit("session.settled", settled());
  const pending = f.record()!;
  const before = f.sets();
  f.race(2, 0, () => ({ ...pending, handledTerminal: 12 }));
  await f.emit("session.runEnded", ended(13));
  assertEquals(f.sets(), before + 3);
  assertEquals(f.record()?.pendingQuietTerminal, 13);
  assertEquals(f.record()?.handledTerminal, 12);
  assertEquals(f.warnings, []);
});
