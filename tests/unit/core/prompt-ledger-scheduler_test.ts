// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  IndexMetadata,
  LedgerState,
  PromptDeliveryCapability,
} from "@otk/protocol";
import {
  activityEvidence,
  activityKnown,
  BLOCKER_RECHECK_DELAYS_MS,
  blockerCleared,
  decideDelivery,
  decisionNeedsLiveHydrate,
  handedAtOnce,
  heldBlocker,
  inFlightReason,
  inherited,
  legacyObservationNeedsLiveHydrate,
  nativeIdle,
  nextBlockerRecheckDelay,
  normalizedActivityForEvidence,
  promptSelectionIdle,
  type SchedulingRecord,
} from "../../../core/features/prompt-ledger/scheduler.ts";

const v2: PromptDeliveryCapability = {
  queue: "native",
  steer: true,
  recall: "native-pending",
  interruptScope: "session-and-attached-work",
  commandIdentity: false,
  shellPrompt: false,
};
const v1: PromptDeliveryCapability = {
  queue: "after-idle",
  steer: false,
  recall: "before-handoff",
  interruptScope: "session-and-task-jobs",
  commandIdentity: true,
  shellPrompt: true,
};

function metadata(
  status: IndexMetadata["status"],
  extra: Partial<IndexMetadata> = {},
): IndexMetadata {
  return {
    id: "s",
    directory: "/d",
    projectID: "p",
    title: "T",
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status,
    activityAuthority: "current",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...extra,
  };
}
const record = (
  messageID: string,
  state: LedgerState = { phase: "admitted" },
  intent: "queue" | "steer" = "queue",
): SchedulingRecord => ({ messageID, intent, state });
const facts = (row?: IndexMetadata) => ({
  connected: true,
  available: true,
  metadata: row,
});
// Helpers, a pending completion and a terminal process make V1 busy; V2 does
// not wait for any of them.
const helpers = metadata("busy", {
  activity: { completion: { pending: ["helper-1", "helper-2"] } },
} as Partial<IndexMetadata>);

Deno.test("2.249 V2 hands Queue to the native queue at once, during helpers and notifications", () => {
  assertEquals(decideDelivery(record("a"), [], v2, facts(helpers)), {
    kind: "hand",
    mode: "queue",
  });
  assertEquals(
    decideDelivery(record("a"), [], v2, facts(metadata("idle"))),
    { kind: "hand", mode: "queue" },
  );
  // The decision is level-triggered: unknown activity does not hold V2.
  assertEquals(
    decideDelivery(
      record("a"),
      [],
      v2,
      facts(
        metadata("busy", { activityAuthority: "stale" }),
      ),
    ),
    { kind: "hand", mode: "queue" },
  );
});

Deno.test("V1 holds Queue with its named limit and hands it at a qualified idle", () => {
  assertEquals(decideDelivery(record("a"), [], v1, facts(helpers)), {
    kind: "hold",
    reason: "current-reply",
  });
  assertEquals(
    decideDelivery(record("a"), [], v1, facts(metadata("idle"))),
    { kind: "hand", mode: "idle" },
  );
  assertEquals(
    decideDelivery(
      record("a"),
      [],
      v1,
      facts(
        metadata("idle", { activityAuthority: "unknown" }),
      ),
    ),
    { kind: "hold", reason: "activity-unknown" },
  );
  assertEquals(decideDelivery(record("a"), [], v1, facts()), {
    kind: "hold",
    reason: "activity-unknown",
  });
});

Deno.test("admission order: one handoff in flight per session, and Queue never overtakes", () => {
  const handing = record("a", { phase: "handed", evidence: "in-flight" });
  assertEquals(decideDelivery(record("b"), [handing], v2, facts(helpers)), {
    kind: "hold",
    reason: "earlier-prompt",
  });
  const accepted = record("a", { phase: "accepted", evidence: "native-inbox" });
  assertEquals(decideDelivery(record("b"), [accepted], v2, facts(helpers)), {
    kind: "hand",
    mode: "queue",
  });
  // An unknown earlier outcome never holds independent work.
  const unknown = record("a", { phase: "unknown", evidence: "no-receipt" });
  assertEquals(decideDelivery(record("b"), [unknown], v2, facts(helpers)), {
    kind: "hand",
    mode: "queue",
  });
  const held = record("a", { phase: "waiting", reason: "current-reply" });
  assertEquals(decideDelivery(record("b"), [held], v1, facts(helpers)), {
    kind: "hold",
    reason: "current-reply",
  });
  const consent = record("a", { phase: "waiting", reason: "consent" });
  assertEquals(decideDelivery(record("b"), [consent], v2, facts(helpers)), {
    kind: "hold",
    reason: "earlier-prompt",
  });
  // An explicit Steer may pass a held Queue prompt, as before.
  assertEquals(
    decideDelivery(
      record("s", undefined, "steer"),
      [consent],
      v2,
      facts(helpers),
    ),
    { kind: "hand", mode: "steer" },
  );
});

Deno.test("session conditions hold every prompt with their own reason", () => {
  assertEquals(
    decideDelivery(record("a"), [], v2, {
      ...facts(helpers),
      connected: false,
    }),
    { kind: "hold", reason: "disconnected" },
  );
  assertEquals(
    decideDelivery(record("a"), [], v2, {
      ...facts(helpers),
      available: false,
    }),
    { kind: "hold", reason: "session-unavailable" },
  );
  const asking = metadata("busy", {
    attention: {
      permissions: 0,
      questions: 1,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  assertEquals(decideDelivery(record("a"), [], v2, facts(asking)), {
    kind: "hold",
    reason: "waiting-for-user",
  });
  // A consent hold waits only for the user's explicit choice.
  assertEquals(
    decideDelivery(
      record("a", { phase: "waiting", reason: "consent" }),
      [],
      v2,
      facts(metadata("idle")),
    ),
    { kind: "none" },
  );
  for (
    const state of [
      { phase: "handed", evidence: "in-flight" },
      { phase: "accepted", evidence: "native-inbox" },
      { phase: "unknown", evidence: "no-receipt" },
    ] as LedgerState[]
  ) {
    assertEquals(decideDelivery(record("a", state), [], v2, facts(helpers)), {
      kind: "none",
    });
  }
});

Deno.test("a refused V2 selection change is retried only at a qualified idle", () => {
  const held = record("a", { phase: "waiting", reason: "selection-change" });
  assertEquals(decideDelivery(held, [], v2, facts(helpers)), {
    kind: "hold",
    reason: "selection-change",
  });
  assertEquals(decideDelivery(held, [], v2, facts(metadata("idle"))), {
    kind: "hand",
    mode: "queue",
  });
});

Deno.test("Steer is native on V2 only", () => {
  assertEquals(
    decideDelivery(record("a", undefined, "steer"), [], v2, facts(helpers)),
    { kind: "hand", mode: "steer" },
  );
  assertEquals(
    decideDelivery(record("a", undefined, "steer"), [], v1, facts(helpers)),
    { kind: "hold", reason: "current-reply" },
  );
});

Deno.test("a later prompt inherits a session-wide reason, otherwise waits for the earlier prompt", () => {
  assertEquals(
    inherited({ phase: "waiting", reason: "disconnected" }),
    "disconnected",
  );
  assertEquals(
    inherited({ phase: "waiting", reason: "selection-change" }),
    "earlier-prompt",
  );
  assertEquals(inherited({ phase: "admitted" }), "earlier-prompt");
});

Deno.test("nativeIdle stays conservative for recovery while promptSelectionIdle ignores background jobs in completion.pending", () => {
  assertEquals(nativeIdle(metadata("idle")), true);
  assertEquals(nativeIdle(metadata("busy")), false);
  assertEquals(nativeIdle(helpers), false);
  const idleWithBg = metadata("idle", {
    activity: {
      completion: {
        pending: ["result:bg-shell-1", "unconfirmed-result:bg-subagent-2"],
      },
    },
  } as Partial<IndexMetadata>);
  assertEquals(nativeIdle(idleWithBg), false);
  assertEquals(promptSelectionIdle(idleWithBg), true);
  const idleWithContinuation = metadata("idle", {
    activity: { completion: { pending: [], continuation: ["c"] } },
  } as Partial<IndexMetadata>);
  assertEquals(nativeIdle(idleWithContinuation), false);
  assertEquals(promptSelectionIdle(idleWithContinuation), false);
  assertEquals(nativeIdle(undefined), false);
  assertEquals(promptSelectionIdle(undefined), false);
});

Deno.test("2.407: background jobs in completion.pending do not hold blockerCleared or idle delivery", () => {
  const idleWithBackground = metadata("idle", {
    activity: {
      completion: {
        pending: ["result:bg-1", "unconfirmed-result:bg-2"],
        continuation: [],
      },
    },
  });
  const idleWithContinuation = metadata("idle", {
    activity: {
      completion: {
        pending: ["native-admission"],
        continuation: ["native-admission"],
      },
    },
  });
  const block = { reason: "selection-change" as const, since: 2 };
  assertEquals(
    blockerCleared(block, {
      metadata: idleWithBackground,
      activityRevision: 3,
    }),
    true,
  );
  assertEquals(
    blockerCleared(block, {
      metadata: idleWithContinuation,
      activityRevision: 3,
    }),
    false,
  );
  const blocked: SchedulingRecord = {
    ...record("a", { phase: "waiting", reason: "selection-change" }),
    blocker: block,
  };
  assertEquals(
    decideDelivery(blocked, [], v2, {
      ...facts(idleWithBackground),
      activityRevision: 3,
    }),
    { kind: "hand", mode: "queue" },
  );
  assertEquals(
    decideDelivery(record("a"), [], v1, facts(idleWithBackground)),
    { kind: "hand", mode: "idle" },
  );
});

Deno.test("2.407 nextBlockerRecheckDelay schedules bounded rechecks only when turn-idle and not yet cleared", () => {
  const block = { reason: "selection-change" as const, since: 2 };
  assertEquals(
    nextBlockerRecheckDelay(
      block,
      { metadata: metadata("busy"), activityRevision: 2 },
      0,
    ),
    undefined,
  );
  assertEquals(
    nextBlockerRecheckDelay(
      block,
      { metadata: metadata("idle"), activityRevision: 3 },
      0,
    ),
    undefined,
  );
  assertEquals(
    nextBlockerRecheckDelay(
      block,
      { metadata: metadata("idle"), activityRevision: 2 },
      0,
    ),
    BLOCKER_RECHECK_DELAYS_MS[0],
  );
  assertEquals(
    nextBlockerRecheckDelay(
      block,
      { metadata: metadata("idle"), activityRevision: 2 },
      BLOCKER_RECHECK_DELAYS_MS.length,
    ),
    undefined,
  );
});

Deno.test("a command or shell record is handed at once, past a reply, the queue and a question", () => {
  const asking = metadata("busy", {
    attention: {
      permissions: 1,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  const held = record("a", { phase: "waiting", reason: "current-reply" });
  for (const kind of ["command", "shell"] as const) {
    const now = { ...record(kind), kind };
    for (const capability of [v1, v2]) {
      assertEquals(decideDelivery(now, [held], capability, facts(asking)), {
        kind: "hand",
        mode: "idle",
      });
    }
    // Still one operation in flight per session, and only while connected.
    assertEquals(
      decideDelivery(
        now,
        [record("a", {
          phase: "handed",
          evidence: "in-flight",
        })],
        v2,
        facts(helpers),
      ),
      { kind: "hold", reason: "earlier-prompt" },
    );
    assertEquals(
      decideDelivery(now, [], v1, { ...facts(helpers), connected: false }),
      { kind: "hold", reason: "disconnected" },
    );
  }
  assertEquals(handedAtOnce({ kind: "prompt" }), false);
  assertEquals(handedAtOnce({}), false);
});

Deno.test("a prompt behind a running shell command waits, named, on both lanes; behind it the next one inherits", () => {
  const shell = {
    ...record("sh", { phase: "handed", evidence: "in-flight" }),
    kind: "shell" as const,
  };
  for (const capability of [v1, v2]) {
    assertEquals(
      decideDelivery(record("p"), [shell], capability, facts(metadata("idle"))),
      { kind: "hold", reason: "shell-running" },
    );
  }
  assertEquals(inFlightReason(shell), "shell-running");
  assertEquals(inFlightReason({ kind: "command" }), "earlier-prompt");
  assertEquals(inFlightReason({}), "earlier-prompt");
  assertEquals(
    inherited({ phase: "waiting", reason: "shell-running" }),
    "shell-running",
  );
});

// Addendum 4, rule 1: a native blocker is remembered apart from the shown
// reason, and only fresh activity evidence with an idle session clears it.
const asking = (status: IndexMetadata["status"]) =>
  metadata(status, {
    attention: {
      permissions: 1,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });

Deno.test("2.275: a selection blocker survives a permission ask and settle while native stays busy", () => {
  const blocked: SchedulingRecord = {
    ...record("a", { phase: "waiting", reason: "selection-change" }),
    blocker: { reason: "selection-change", since: 4 },
  };
  // The permission ask is shown, and the blocker stays under it.
  assertEquals(
    decideDelivery(blocked, [], v2, {
      ...facts(asking("busy")),
      activityRevision: 4,
    }),
    { kind: "hold", reason: "waiting-for-user" },
  );
  // The ask settles; the shown reason was overwritten, the blocker was not.
  const overwritten = {
    ...blocked,
    state: { phase: "waiting", reason: "waiting-for-user" } as LedgerState,
  };
  assertEquals(
    decideDelivery(overwritten, [], v2, {
      ...facts(metadata("busy")),
      activityRevision: 4,
    }),
    { kind: "hold", reason: "selection-change" },
  );
  // A stale idle sample without new activity evidence does not clear it.
  assertEquals(
    decideDelivery(overwritten, [], v2, {
      ...facts(metadata("idle")),
      activityRevision: 4,
    }),
    { kind: "hold", reason: "selection-change" },
  );
  // Fresh idle evidence does.
  assertEquals(
    decideDelivery(overwritten, [], v2, {
      ...facts(metadata("idle")),
      activityRevision: 5,
    }),
    { kind: "hand", mode: "queue" },
  );
});

Deno.test("a blocker also holds an explicit Steer, so a refused switch is not retried on every fact", () => {
  const steer: SchedulingRecord = {
    ...record("a", { phase: "waiting", reason: "selection-change" }, "steer"),
    blocker: { reason: "selection-change", since: 0 },
  };
  assertEquals(
    decideDelivery(steer, [], v2, { ...facts(helpers), activityRevision: 3 }),
    { kind: "hold", reason: "selection-change" },
  );
});

Deno.test("blockerCleared needs an idle session and activity since the deferral", () => {
  const block = { reason: "selection-change" as const, since: 2 };
  assertEquals(
    blockerCleared(block, { metadata: metadata("idle"), activityRevision: 2 }),
    false,
  );
  assertEquals(
    blockerCleared(block, { metadata: metadata("busy"), activityRevision: 3 }),
    false,
  );
  assertEquals(
    blockerCleared(block, { metadata: metadata("idle"), activityRevision: 3 }),
    true,
  );
  // Restored without a revision: a current idle level is enough.
  assertEquals(
    blockerCleared({ ...block, since: -1 }, { metadata: metadata("idle") }),
    true,
  );
});

Deno.test("heldBlocker restores a selection wait without memory as needing only idle", () => {
  assertEquals(
    heldBlocker(record("a", { phase: "waiting", reason: "selection-change" })),
    { reason: "selection-change", since: -1 },
  );
  assertEquals(
    heldBlocker(record("a", { phase: "waiting", reason: "waiting-for-user" })),
    undefined,
  );
  const remembered = { reason: "current-reply" as const, since: 7 };
  assertEquals(
    heldBlocker({ ...record("a"), blocker: remembered }),
    remembered,
  );
});

Deno.test("activity evidence ignores attention, titles, timestamps and completion.pending bookkeeping, and tracks continuations and native agent changes", () => {
  const busy = metadata("busy");
  assertEquals(activityEvidence(asking("busy")), activityEvidence(busy));
  assertEquals(
    activityEvidence({ ...busy, title: "Renamed", timeUpdated: 99 }),
    activityEvidence(busy),
  );
  assertEquals(
    activityEvidence({
      ...busy,
      activity: {
        completion: {
          pending: ["start:uuid-1", "native-confirmation", "result:bg-1"],
          continuation: [],
          confirmed: 42,
        },
      },
    }),
    activityEvidence(busy),
  );
  assertEquals(
    normalizedActivityForEvidence({
      terminal: 100,
      completion: {
        pending: ["start:uuid-1", "native-confirmation", "result:bg-1"],
        continuation: ["native-admission"],
        confirmed: 100,
      },
    }),
    {
      terminal: 100,
      completion: { continuation: ["native-admission"] },
    },
  );
  assertEquals(
    normalizedActivityForEvidence({
      completion: {
        pending: ["start:uuid-1", "native-confirmation"],
        continuation: [],
        confirmed: 100,
      },
    }),
    null,
  );
  assertEquals(
    activityEvidence(
      metadata("idle", {
        activity: {
          completion: { pending: [], continuation: ["native-admission"] },
        },
      }),
    ) === activityEvidence(metadata("idle")),
    false,
  );
  assertEquals(
    activityEvidence(busy) === activityEvidence(metadata("idle")),
    false,
  );
  assertEquals(
    activityEvidence(busy) ===
      activityEvidence({ ...busy, activityAuthority: "stale" }),
    false,
  );
  assertEquals(
    activityEvidence({ ...busy, agent: "build" }) ===
      activityEvidence({ ...busy, agent: "plan" }),
    false,
  );
  assertEquals(activityEvidence(undefined), "null");
});

Deno.test("activityKnown, decisionNeedsLiveHydrate, and legacyObservationNeedsLiveHydrate gate live hydration precisely", () => {
  const currentIdle = metadata("idle", { activityAuthority: "current" });
  const staleIdle = metadata("idle", { activityAuthority: "stale" });
  const unknownIdle = metadata("idle", { activityAuthority: "unknown" });

  assertEquals(activityKnown(undefined), false);
  assertEquals(activityKnown(staleIdle), false);
  assertEquals(activityKnown(unknownIdle), false);
  assertEquals(activityKnown(currentIdle), true);

  // None decision never hydrates, even without metadata.
  assertEquals(decisionNeedsLiveHydrate({ kind: "none" }, undefined), false);

  // Absent metadata hydrates for any hand/hold decision.
  assertEquals(
    decisionNeedsLiveHydrate({ kind: "hand", mode: "queue" }, undefined),
    true,
  );
  assertEquals(
    decisionNeedsLiveHydrate(
      { kind: "hold", reason: "disconnected" },
      undefined,
    ),
    true,
  );

  // Indexed hand decision never needs hydration, even when authority is stale/unknown.
  assertEquals(
    decisionNeedsLiveHydrate({ kind: "hand", mode: "queue" }, staleIdle),
    false,
  );
  assertEquals(
    decisionNeedsLiveHydrate({ kind: "hand", mode: "steer" }, unknownIdle),
    false,
  );

  // activity-unknown always needs hydration.
  assertEquals(
    decisionNeedsLiveHydrate(
      { kind: "hold", reason: "activity-unknown" },
      currentIdle,
    ),
    true,
  );

  // selection-change, current-reply, and waiting-for-user hydrate ONLY when !activityKnown.
  for (
    const reason of [
      "selection-change",
      "current-reply",
      "waiting-for-user",
    ] as const
  ) {
    assertEquals(
      decisionNeedsLiveHydrate({ kind: "hold", reason }, staleIdle),
      true,
    );
    assertEquals(
      decisionNeedsLiveHydrate({ kind: "hold", reason }, unknownIdle),
      true,
    );
    assertEquals(
      decisionNeedsLiveHydrate({ kind: "hold", reason }, currentIdle),
      false,
    );
  }

  // Non-activity holds do not hydrate when metadata exists.
  for (
    const reason of [
      "disconnected",
      "session-unavailable",
      "earlier-prompt",
      "shell-running",
      "session-operation",
      "consent",
    ] as const
  ) {
    assertEquals(
      decisionNeedsLiveHydrate({ kind: "hold", reason }, staleIdle),
      false,
    );
  }

  // Legacy unknown-outcome observation hydrates ONLY when !supportsExactCheck && phase === "unknown" && !activityKnown.
  const unknownState: LedgerState = {
    phase: "unknown",
    evidence: "no-receipt",
  };
  assertEquals(
    legacyObservationNeedsLiveHydrate(unknownState, false, staleIdle),
    true,
  );
  assertEquals(
    legacyObservationNeedsLiveHydrate(unknownState, false, undefined),
    true,
  );
  assertEquals(
    legacyObservationNeedsLiveHydrate(unknownState, false, currentIdle),
    false,
  );
  assertEquals(
    legacyObservationNeedsLiveHydrate(unknownState, true, staleIdle),
    false,
  );
  assertEquals(
    legacyObservationNeedsLiveHydrate({ phase: "admitted" }, false, staleIdle),
    false,
  );
});
