// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  IndexMetadata,
  LedgerState,
  PromptDeliveryCapability,
} from "@otk/protocol";
import {
  activityEvidence,
  blockerCleared,
  decideDelivery,
  handedAtOnce,
  heldBlocker,
  inFlightReason,
  inherited,
  nativeIdle,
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
    activity: { questions: { keys: ["q1"], fresh: true } },
  });
  assertEquals(decideDelivery(record("a"), [], v2, facts(asking)), {
    kind: "hold",
    reason: "waiting-for-user",
  });
  // Stale attention counts without fresh activity evidence must not hold prompts.
  const staleAttention = metadata("idle", {
    attention: {
      permissions: 1,
      questions: 1,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  assertEquals(decideDelivery(record("a"), [], v2, facts(staleAttention)), {
    kind: "hand",
    mode: "queue",
  });
  // Fresh forms hold prompts just like questions and permissions.
  const askingForm = metadata("idle", {
    activity: { forms: { keys: ["f1"], fresh: true } },
  });
  assertEquals(decideDelivery(record("a"), [], v2, facts(askingForm)), {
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

Deno.test("V1's qualified idle ignores nothing native and nothing of OTK's own", () => {
  assertEquals(nativeIdle(metadata("idle")), true);
  assertEquals(nativeIdle(metadata("busy")), false);
  assertEquals(nativeIdle(helpers), false);
  assertEquals(
    nativeIdle(metadata("idle", {
      activity: { completion: { pending: [], continuation: ["c"] } },
    } as Partial<IndexMetadata>)),
    false,
  );
  assertEquals(nativeIdle(undefined), false);
});

Deno.test("a command or shell record is handed at once, past a reply, the queue and a question", () => {
  const asking = metadata("busy", {
    attention: {
      permissions: 1,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    activity: { permissions: { keys: ["p1"], fresh: true } },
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
    activity: { permissions: { keys: ["p1"], fresh: true } },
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

Deno.test("activity evidence ignores attention, titles and timestamps", () => {
  const busy = metadata("busy");
  assertEquals(
    activityEvidence({
      ...busy,
      attention: {
        permissions: 1,
        questions: 1,
        childPermissions: 0,
        childQuestions: 0,
      },
    }),
    activityEvidence(busy),
  );
  assertEquals(
    activityEvidence({ ...busy, title: "Renamed", timeUpdated: 99 }),
    activityEvidence(busy),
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
  assertEquals(activityEvidence(undefined), "null");
});
