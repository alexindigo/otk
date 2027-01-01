// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { V2Client } from "../client.ts";
import {
  DEFAULT_AUTO_WAKE_GRACE_MS,
  type NativeInboxItem,
  selectWakeCandidate,
  V2InboxRecovery,
  wakeInboxItem,
} from "../inbox-recovery.ts";
import { V2Pending } from "../pending.ts";

const service = {
  endpoint: { url: "http://127.0.0.1:42" },
  version: "2.5.1",
  pid: 42,
};

function inboxItem(
  overrides: Partial<{
    id: string;
    type: string;
    delivery: string;
    created: number;
  }> = {},
): NativeInboxItem {
  return {
    id: overrides.id ?? "msg_1",
    type: overrides.type ?? "user",
    delivery: overrides.delivery ?? "steer",
    time: { created: overrides.created ?? 1_000 },
    payload: { text: "hello" },
  } as unknown as NativeInboxItem;
}

function sessionJson(
  sessionID: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    data: {
      id: sessionID,
      title: "Test",
      projectID: "proj_1",
      location: { directory: "/repo" },
      time: { created: 500, updated: 1_000, idle: 1_000 },
      outcome: "succeeded",
      cost: 0,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      ...overrides,
    },
  };
}

async function waitUntil(
  check: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

Deno.test("selectWakeCandidate enforces all safety invariants and dwell grace", () => {
  const base = {
    active: false,
    shellBusy: false,
    hasPendingAttention: false,
    hasRevert: false,
    outcome: "succeeded" as string | undefined,
    items: [inboxItem({ id: "msg_u1", created: 1_000 })],
    now: 10_000,
    graceMs: DEFAULT_AUTO_WAKE_GRACE_MS,
  };

  assertEquals(selectWakeCandidate({ ...base, active: true }), {
    kind: "ineligible",
    reason: "active",
  });
  assertEquals(selectWakeCandidate({ ...base, shellBusy: true }), {
    kind: "ineligible",
    reason: "shell",
  });
  assertEquals(selectWakeCandidate({ ...base, hasPendingAttention: true }), {
    kind: "ineligible",
    reason: "attention",
  });
  assertEquals(selectWakeCandidate({ ...base, hasRevert: true }), {
    kind: "ineligible",
    reason: "revert",
  });
  for (const outcome of ["interrupted", "failed", undefined]) {
    assertEquals(selectWakeCandidate({ ...base, outcome }), {
      kind: "ineligible",
      reason: "outcome",
    });
  }

  // Never auto-wake parked queue items or synthetic / compaction / move items.
  assertEquals(
    selectWakeCandidate({
      ...base,
      items: [
        inboxItem({ id: "msg_q", type: "user", delivery: "queue" }),
        inboxItem({ id: "msg_s", type: "synthetic", delivery: "steer" }),
        inboxItem({ id: "msg_c", type: "compaction", delivery: "steer" }),
        inboxItem({ id: "msg_m", type: "move", delivery: "steer" }),
      ],
    }),
    { kind: "ineligible", reason: "empty" },
  );

  // Selects oldest eligible user/steer item even when non-eligible rows precede it.
  const firstEligible = inboxItem({ id: "msg_u2", created: 1_000 });
  const secondEligible = inboxItem({ id: "msg_u3", created: 2_000 });
  assertEquals(
    selectWakeCandidate({
      ...base,
      items: [
        inboxItem({ id: "msg_s", type: "synthetic", delivery: "steer" }),
        inboxItem({ id: "msg_q", type: "user", delivery: "queue" }),
        firstEligible,
        secondEligible,
      ],
    }),
    { kind: "wake", item: firstEligible },
  );

  // Dwell grace wait behavior (including minimum 100ms clamp).
  assertEquals(
    selectWakeCandidate({ ...base, now: 5_000 }),
    { kind: "wait", remainingMs: 4_000, item: base.items[0] },
  );
  assertEquals(
    selectWakeCandidate({ ...base, now: 8_950 }),
    { kind: "wait", remainingMs: 100, item: base.items[0] },
  );
  assertEquals(
    selectWakeCandidate({ ...base, now: 9_000 }),
    { kind: "wake", item: base.items[0] },
  );
});

Deno.test("wakeInboxItem toggles steer->queue->steer, patches queue->steer, and classifies 409/404/405/501 cleanly", async () => {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const client = new V2Client(
    service,
    1_000,
    new AbortController().signal,
    (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method: init?.method ?? "GET", path: url.pathname, body });
      return Promise.resolve(new Response(null, { status: 204 }));
    },
  );

  assertEquals(
    await wakeInboxItem(client, "ses_1", {
      id: "msg_steer",
      delivery: "steer",
    }),
    "woken",
  );
  assertEquals(calls, [
    {
      method: "PATCH",
      path: "/api/session/ses_1/inbox/msg_steer",
      body: { delivery: "queue" },
    },
    {
      method: "PATCH",
      path: "/api/session/ses_1/inbox/msg_steer",
      body: { delivery: "steer" },
    },
  ]);

  calls.length = 0;
  assertEquals(
    await wakeInboxItem(client, "ses_1", { id: "msg_q", delivery: "queue" }),
    "woken",
  );
  assertEquals(calls, [
    {
      method: "PATCH",
      path: "/api/session/ses_1/inbox/msg_q",
      body: { delivery: "steer" },
    },
  ]);

  // 409 Conflict on step 1 or step 2 returns "conflict" without throwing.
  for (const conflictOn of [1, 2]) {
    let step = 0;
    const conflictClient = new V2Client(
      service,
      1_000,
      new AbortController().signal,
      () => {
        step++;
        if (step === conflictOn) {
          return Promise.resolve(
            Response.json(
              { _tag: "ConflictError", message: "Inbox item already changed" },
              { status: 409 },
            ),
          );
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    );
    assertEquals(
      await wakeInboxItem(conflictClient, "ses_1", {
        id: "msg_c",
        delivery: "steer",
      }),
      "conflict",
    );
    assertEquals(step, conflictOn);
  }

  // 404 / 405 / 501 (not SessionNotFoundError) returns "unsupported".
  for (const status of [404, 405, 501]) {
    const unsupportedClient = new V2Client(
      service,
      1_000,
      new AbortController().signal,
      () => Promise.resolve(new Response(null, { status })),
    );
    assertEquals(
      await wakeInboxItem(unsupportedClient, "ses_1", {
        id: "msg_u",
        delivery: "steer",
      }),
      "unsupported",
    );
  }

  // SessionNotFoundError (404) must NOT be misclassified as unsupported.
  const missingClient = new V2Client(
    service,
    1_000,
    new AbortController().signal,
    () =>
      Promise.resolve(
        Response.json(
          { _tag: "SessionNotFoundError", message: "Session not found" },
          { status: 404 },
        ),
      ),
  );
  await assertRejects(() =>
    wakeInboxItem(missingClient, "ses_missing", {
      id: "msg_m",
      delivery: "steer",
    })
  );
});

Deno.test("V2InboxRecovery auto-wakes stranded idle succeeded session, caps retries, and emits one exhaustion diagnostic", async () => {
  let now = 20_000;
  const patches: { path: string; delivery: string }[] = [];
  const diagnostics: unknown[] = [];
  const client = new V2Client(
    service,
    1_000,
    new AbortController().signal,
    (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/session/active") {
        return Promise.resolve(Response.json({ data: {} }));
      }
      if (url.pathname === "/api/session/ses_stranded") {
        return Promise.resolve(Response.json(sessionJson("ses_stranded")));
      }
      if (url.pathname === "/api/session/ses_stranded/inbox") {
        return Promise.resolve(
          Response.json({
            data: [inboxItem({ id: "msg_stuck", created: 1_000 })],
          }),
        );
      }
      if (
        init?.method === "PATCH" &&
        url.pathname === "/api/session/ses_stranded/inbox/msg_stuck"
      ) {
        const body = JSON.parse(String(init.body));
        patches.push({ path: url.pathname, delivery: body.delivery });
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    },
  );

  const recovery = new V2InboxRecovery({
    client: () => client,
    isRunning: () => false,
    isShellBusy: () => false,
    hasPendingAttention: () => false,
    diagnostic: (err) => diagnostics.push(err),
    now: () => now,
    graceMs: 10,
    retryBackoffMs: 25,
    maxAttempts: 2,
  });

  try {
    recovery.observe("ses_stranded", [
      inboxItem({ id: "msg_stuck", created: 1_000 }),
    ]);

    // Attempt 1 fires immediately (age 19_000 >= graceMs 10).
    await waitUntil(() => patches.length === 2);
    assertEquals(patches, [
      { path: "/api/session/ses_stranded/inbox/msg_stuck", delivery: "queue" },
      { path: "/api/session/ses_stranded/inbox/msg_stuck", delivery: "steer" },
    ]);
    assertEquals(diagnostics.length, 0);

    // Advance virtual clock past backoff so attempt 2 runs.
    now += 30;
    await waitUntil(() => patches.length === 4);
    assertEquals(diagnostics.length, 0);

    // Follow-up after attempt 2 observes item still stranded -> emits ONE diagnostic and stops permanently.
    now += 30;
    await waitUntil(() => diagnostics.length === 1);
    assertEquals(patches.length, 4);

    // Even if inspected again, no further patches or duplicate diagnostics occur.
    recovery.inspect("ses_stranded", 0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assertEquals(patches.length, 4);
    assertEquals(diagnostics.length, 1);

    // Settling the item clears its attempt cap cleanly.
    recovery.settled("ses_stranded", "msg_stuck");
    recovery.inspect("ses_stranded", 0);
    await waitUntil(() => patches.length === 6);
  } finally {
    await recovery.stop();
  }
});

Deno.test("V2InboxRecovery respects fresh native gates (active, revert, non-succeeded, unsupported per client generation) and cleans up on cancel/reset/stop", async () => {
  const diagnostics: unknown[] = [];
  let activeResponse: Record<string, unknown> = {};
  let sessionOverride: Record<string, unknown> = { outcome: "interrupted" };
  let inboxStatus = 200;
  let inboxReads = 0;
  let patchCalls = 0;

  const makeClient = (controller: AbortController) =>
    new V2Client(
      service,
      1_000,
      controller.signal,
      (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/session/active") {
          return Promise.resolve(Response.json({ data: activeResponse }));
        }
        if (url.pathname === "/api/session/ses_gate") {
          return Promise.resolve(
            Response.json(sessionJson("ses_gate", sessionOverride)),
          );
        }
        if (url.pathname === "/api/session/ses_gate/inbox") {
          inboxReads++;
          if (inboxStatus !== 200) {
            return Promise.resolve(new Response(null, { status: inboxStatus }));
          }
          return Promise.resolve(
            Response.json({
              data: [inboxItem({ id: "msg_g", created: 1_000 })],
            }),
          );
        }
        if (init?.method === "PATCH") {
          patchCalls++;
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      },
    );

  let controller = new AbortController();
  let client = makeClient(controller);
  const recovery = new V2InboxRecovery({
    client: () => client,
    isRunning: () => false,
    isShellBusy: () => false,
    hasPendingAttention: () => false,
    diagnostic: (err) => diagnostics.push(err),
    now: () => 20_000,
    graceMs: 10,
    retryBackoffMs: 25,
  });

  try {
    // 1. outcome === "interrupted" -> bails BEFORE reading inbox!
    recovery.inspect("ses_gate", 0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assertEquals(inboxReads, 0);
    assertEquals(patchCalls, 0);

    // 2. staged revert -> bails BEFORE reading inbox!
    sessionOverride = {
      outcome: "succeeded",
      revert: { messageID: "msg_prev" },
    };
    recovery.inspect("ses_gate", 0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assertEquals(inboxReads, 0);
    assertEquals(patchCalls, 0);

    // 3. fresh active[sessionID] -> bails before session.get/inbox!
    activeResponse = { ses_gate: { started: 1 } };
    sessionOverride = { outcome: "succeeded" };
    recovery.inspect("ses_gate", 0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assertEquals(inboxReads, 0);
    assertEquals(patchCalls, 0);

    // 4. 404 on inbox.list marks current client unsupported without diagnostic noise.
    activeResponse = {};
    inboxStatus = 404;
    recovery.inspect("ses_gate", 0);
    await waitUntil(() => inboxReads === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    recovery.inspect("ses_gate", 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assertEquals(inboxReads, 1);
    assertEquals(diagnostics.length, 0);

    // 5. New client generation clears unsupported status and wakes successfully.
    controller.abort();
    recovery.reset();
    controller = new AbortController();
    client = makeClient(controller);
    inboxStatus = 200;
    recovery.inspect("ses_gate", 0);
    await waitUntil(() => patchCalls === 2);
    assertEquals(diagnostics.length, 0);

    // 6. Cancel prevents a scheduled timer from firing.
    recovery.cancel("ses_gate");
    const before = patchCalls;
    recovery.schedule("ses_gate", "msg_g2", 19_950);
    recovery.cancel("ses_gate");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assertEquals(patchCalls, before);
  } finally {
    await recovery.stop();
    controller.abort();
  }
});

Deno.test("V2Pending.hasActiveForSession tracks non-stale permissions, forms, and unlocated items accurately", () => {
  const client = new V2Client(
    service,
    1_000,
    new AbortController().signal,
    () => Promise.resolve(new Response(null, { status: 404 })),
  );
  const pending = new V2Pending(
    () => client,
    () => undefined,
    () => {},
    () => {},
    () => {},
    () => {},
  );

  assertEquals(pending.hasActiveForSession("ses_a"), false);

  assertEquals(
    pending.acceptPermission({ directory: "/repo" }, {
      id: "perm_1",
      sessionID: "ses_a",
      action: "bash",
      resources: ["ls"],
      always: [],
      metadata: {},
    }),
    true,
  );
  assertEquals(pending.hasActiveForSession("ses_a"), true);
  assertEquals(pending.hasActiveForSession("ses_b"), false);

  // Marking permissions uncertain marks perm_1 stale so it no longer blocks.
  pending.uncertain();
  assertEquals(pending.hasActiveForSession("ses_a"), false);

  // Active form blocks recovery for its session.
  assertEquals(
    pending.acceptForm({ directory: "/repo" }, {
      id: "form_1",
      sessionID: "ses_c",
      title: "Confirm",
      fields: [{ key: "ok", type: "text", label: "OK" }],
    }),
    true,
  );
  assertEquals(pending.hasActiveForSession("ses_c"), true);

  // Unlocated live permission counts as active attention immediately.
  assertEquals(
    pending.acceptPermission(undefined, {
      id: "perm_2",
      sessionID: "ses_b",
      action: "bash",
      resources: ["pwd"],
      always: [],
      metadata: {},
    }),
    true,
  );
  assertEquals(pending.hasActiveForSession("ses_b"), true);
});
