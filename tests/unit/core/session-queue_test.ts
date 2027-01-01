// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import type * as Contract from "@otk/contract";
import type { Harness } from "@otk/harness";
import {
  OtkDb,
  pluginPolicyMigrations,
  promptLedgerMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  type OutboxFrame as ProtocolOutboxFrame,
  type PromptDeliveryCapability,
  type SessionQueueResumeResult,
} from "@otk/protocol";
import {
  IndexStore,
  InstanceRegistry,
  PromptLedger,
  registerSessionQueue,
  RpcRegistry,
} from "../../../core/mod.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import {
  parseSessionQueueResumed,
  sessionQueueResumedReceipt,
} from "../../../core/features/session-queue.ts";
import {
  additionalCapabilities,
  declaredMembers,
  sessionQueueResumeOutcome,
} from "../../../core/reports/legacy-capabilities.ts";
import {
  inboxDeliveryFor,
  messageFactToMessage,
} from "../../../core/reports/bridge.ts";
import {
  ledgerItem,
  ledgerNativeInboxIdle,
} from "../../../core/features/prompt-ledger/projection.ts";
import { fixture } from "./support.ts";
import { test } from "../../support/resources.ts";

Deno.test("parseSessionQueueResumed and sessionQueueResumeOutcome validate outcomes strictly", () => {
  for (const outcome of ["resumed", "already-running", "empty", "unknown"]) {
    assertEquals(parseSessionQueueResumed({ outcome }), { outcome });
  }
  assertThrows(() => parseSessionQueueResumed({ outcome: "bogus" }));
  assertThrows(() => parseSessionQueueResumed(null));
  assertEquals(sessionQueueResumedReceipt.kind, "session-queue-resumed");

  assertEquals(sessionQueueResumeOutcome("resumed"), "resumed");
  assertEquals(sessionQueueResumeOutcome("already-running"), "already-running");
  assertEquals(sessionQueueResumeOutcome("empty"), "empty");
  assertEquals(sessionQueueResumeOutcome("unexpected"), "unknown");
});

Deno.test("legacy-capabilities bridges sessions.queue.resume to sessionQueue.resumeQueue", async () => {
  const seen: string[] = [];
  const capabilities: Contract.AdapterCapabilities = {
    "sessions.queue": {
      resume({ id }) {
        seen.push(id);
        return Promise.resolve({ outcome: "resumed" });
      },
    },
  };
  assertEquals(declaredMembers(capabilities), ["sessions.queue.resume"]);
  const bridged = additionalCapabilities(capabilities, () => true, {
    call: () => ({ signal: new AbortController().signal }),
    read: (_m, _i, _c, fallback) => fallback(),
    result: (p) => p,
    session: () => {
      throw new Error("unused");
    },
    listQuestions: () => Promise.resolve([]),
  });
  assert(bridged.sessionQueue);
  assertEquals(
    await bridged.sessionQueue.resumeQueue("tstv1-ses_1"),
    { outcome: "resumed" },
  );
  assertEquals(seen, ["tstv1-ses_1"]);
});

Deno.test("bridge.ts inboxDeliveryFor preserves deliveryMode on both user and context messages", () => {
  assertEquals(inboxDeliveryFor("queue"), { inbox: { delivery: "queue" } });
  assertEquals(inboxDeliveryFor("steer"), { inbox: { delivery: "steer" } });
  assertEquals(inboxDeliveryFor(undefined), {});

  const user = messageFactToMessage("tstv1-ses_1" as Contract.SessionID, {
    id: "m_user",
    role: "user",
    deliveryMode: "steer",
    time: { created: 10 },
    parts: [{ kind: "text", id: "p1", text: "hi" }],
  });
  assertEquals(user.role, "user");
  if (user.role === "user") assertEquals(user.inbox, { delivery: "steer" });

  const ctx = messageFactToMessage("tstv1-ses_1" as Contract.SessionID, {
    id: "m_ctx",
    role: "context",
    deliveryMode: "queue",
    time: { created: 11 },
    parts: [],
  });
  assertEquals(ctx.role, "context");
  if (ctx.role === "context") assertEquals(ctx.inbox, { delivery: "queue" });
});

test("registerSessionQueue dispatches session.resumeQueue and omits registration when standalone lacks capability", async () => {
  const db = new OtkDb(await fixture(), [], { busyms: 5000 });
  const calls: string[] = [];
  const harness = {
    core: {
      getSession: (id: string) => Promise.resolve({ id, directory: "/p" }),
      identities: (ids: readonly string[]) =>
        Promise.resolve(ids.map((id) => ({ id, directory: "/p" }))),
    },
    capabilities: {
      sessionQueue: {
        resumeQueue(id: string): Promise<SessionQueueResumeResult> {
          calls.push(id);
          return Promise.resolve({ outcome: "resumed" });
        },
      },
    },
  } as unknown as Harness;
  try {
    const rpc = new RpcRegistry(harness, db);
    registerSessionQueue(rpc, harness);
    assertEquals(rpc.methods(), ["session.resumeQueue"]);
    assertEquals(
      await rpc.dispatch("session.resumeQueue", { sessionID: "tstv1-ses_1" }),
      { outcome: "resumed" },
    );
    assertEquals(calls, ["tstv1-ses_1"]);

    const without = new RpcRegistry(
      { ...harness, capabilities: {} } as unknown as Harness,
      db,
    );
    registerSessionQueue(
      without,
      { ...harness, capabilities: {} } as unknown as Harness,
    );
    assertEquals(without.methods(), []);
  } finally {
    await db.close();
  }
});

test("PromptLedger projects sessionIdle on accepted native-inbox items and coalesces idle-edge republication", async () => {
  const v2Delivery: PromptDeliveryCapability = {
    queue: "native",
    steer: true,
    recall: "native-pending",
    interruptScope: "session-and-attached-work",
    commandIdentity: false,
    shellPrompt: false,
  };
  assertEquals(
    ledgerNativeInboxIdle(
      { phase: "accepted", evidence: "native-inbox" },
      { idle: true },
    ),
    true,
  );
  assertEquals(
    ledgerNativeInboxIdle(
      { phase: "accepted", evidence: "native-inbox" },
      { idle: false },
    ),
    false,
  );
  assertEquals(
    ledgerNativeInboxIdle(
      { phase: "accepted", evidence: "native-history" },
      { idle: true },
    ),
    false,
  );

  const projected = ledgerItem(
    {
      sessionID: "tstv1-ses_1",
      messageID: "msg_1",
      createdAt: 1,
      kind: "prompt",
      intent: "steer",
      state: { phase: "accepted", evidence: "native-inbox" },
      fingerprint: "fp",
      automation: false,
    } as unknown as Parameters<typeof ledgerItem>[0],
    [{ kind: "text", text: "queued" }],
    { idle: true, checkable: true, delivery: v2Delivery },
  );
  assertEquals(projected.sessionIdle, true);

  const db = new OtkDb(
    await fixture(),
    [sessionOwnersMigrations, promptLedgerMigrations, pluginPolicyMigrations],
    { busyms: 5000 },
  );
  const index = new IndexStore();
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  index.bindProjectOwners(ownership, "host");
  const harness = {
    core: {
      kind: "stub",
      version: "1.0.0",
      getSession: (id: string) =>
        Promise.resolve({
          id,
          directory: "/p",
          projectID: "p",
          title: "Test",
          time: { created: 1, updated: 1 },
          archived: false,
        }),
      identities: (ids: readonly string[]) =>
        Promise.resolve(ids.map((id) => ({ id, directory: "/p" }))),
      listMessages: (id: string) =>
        Promise.resolve({
          sessionID: id,
          items: [],
          older: null,
          clock: { epoch: "e", seq: 0 },
          from: { epoch: "e", seq: 0 },
          version: { generation: 1, revision: 0 },
          session: {
            id,
            directory: "/p",
            projectID: "p",
            title: "Test",
            time: { created: 1, updated: 1 },
            archived: false,
          },
          turns: {},
          helpers: {},
          recovering: [],
          catchup: [],
        }),
    },
    capabilities: {
      prompt: {
        delivery: v2Delivery,
        prompt: (input: { messageID?: string }) =>
          Promise.resolve({
            messageID: input.messageID ?? "msg_12345678901234567890",
            state: "queued" as const,
            delivery: "steer" as const,
          }),
        abort: () => Promise.resolve(),
      },
    },
  } as unknown as Harness;
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, harness);
  instances.default.connectionState = "connected";
  const rpc = new RpcRegistry(harness, db);
  rpc.bindSessions(instances, ownership);
  const ledger = new PromptLedger(rpc, index);
  ledger.start(
    {
      listenSessionEffectSettled: () => () => {},
      sessionEffectPending: () => false,
      sessionEffect: (
        _principal: string,
        _id: string,
        _signal: AbortSignal,
        run: (wait: <R>(ready: Promise<R>) => Promise<R>) => Promise<unknown>,
      ) => run((ready) => ready),
    } as unknown as import("../../../core/requests/coordinator.ts").RequestCoordinator,
    "local",
  );
  const frames: ProtocolOutboxFrame[] = [];
  const stop = ledger.open(() =>
    ({ selected: "tstv1-ses_1" }) as import("@otk/protocol").ViewLease
  ).listen((frame) => {
    if (frame.t === "session.outbox") frames.push(frame);
  });
  try {
    const attention = {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    };
    index.upsertMetadata({
      id: "tstv1-ses_1",
      directory: "/p",
      projectID: "p",
      title: "Test",
      status: "busy",
      timeCreated: 1,
      timeUpdated: 1,
      archived: false,
      activityAuthority: "current",
      attention,
    });
    await rpc.prepare("session.outbox.enqueue", {
      sessionID: "tstv1-ses_1",
      messageID: "msg_12345678901234567890",
      mode: "normal",
      delivery: "steer",
      parts: [{ kind: "text", text: "follow up" }],
    }).run();
    // Wait until prompt transitions to accepted/native-inbox while busy.
    for (let i = 0; i < 40; i++) {
      const last = frames.at(-1);
      if (
        last?.items[0]?.state.phase === "accepted" &&
        last.items[0].state.evidence === "native-inbox"
      ) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const busyFrame = frames.at(-1);
    assertEquals(busyFrame?.items[0]?.state.phase, "accepted");
    assertEquals(busyFrame?.items[0]?.sessionIdle, undefined);

    // Transition session to idle: exactly one republished OutboxFrame with sessionIdle: true.
    const countBeforeIdle = frames.length;
    index.upsertMetadata({
      id: "tstv1-ses_1",
      directory: "/p",
      projectID: "p",
      title: "Test",
      status: "idle",
      timeCreated: 1,
      timeUpdated: 2,
      archived: false,
      activity: { terminal: 2, outcome: "succeeded" },
      activityAuthority: "current",
      attention,
    });
    assertEquals(frames.length, countBeforeIdle + 1);
    assertEquals(frames.at(-1)?.items[0]?.sessionIdle, true);
  } finally {
    stop();
    ledger.close();
    await db.close();
  }
});
