// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  OtkDb,
  pluginPolicyMigrations,
  promptLedgerMigrations,
  PromptLedgerStore,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { IndexStore, RpcRegistry } from "../../../core/mod.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import {
  type ContentOp,
  ledgerLabel,
  type LedgerState,
  OperationFailure,
  type OutboxStatus,
  type PromptDeliveryCapability,
  type PromptEvidence,
  type PromptInput,
  type PromptReceipt,
  type WithdrawReceipt,
} from "@otk/protocol";
import {
  admitKnownLedgerSession,
  blockedReason,
  checkSubmissionEligibility,
  contentFact,
  failureFact,
  handoffBlocker,
  inboxCleared,
  isFencedPendingActive,
  jsonValue,
  ledgerInput,
  nativeWithdrawalFact,
  observedAbsenceFact,
  PromptLedger,
  receiptFact,
  reconcileCheckedEvidence,
  remembersBlocker,
  reportedPromotion,
  retainedOutboxRejection,
  shouldConcludeObservedAbsence,
  stopCancelledFact,
} from "../../../core/features/prompt-ledger/ledger.ts";
import type { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { stub } from "./rpc_test.ts";
import {
  isNonHumanPrompt,
  ledgerCheckable,
  ledgerNativeCancellable,
  ledgerRecallable,
  nativeBubble,
  nativePromptAbsent,
  stoppedBeforeStart,
} from "../../../core/features/prompt-ledger/projection.ts";
import {
  bindReportedReads,
  type ReportedReads,
} from "../../../core/reports/reads.ts";
import { register as registerPrompt } from "../../../core/features/prompt.ts";
import type { Harness } from "@otk/harness";
import { fixture } from "./support.ts";
import { test } from "../../support/resources.ts";

const v1: PromptDeliveryCapability = {
  queue: "after-idle",
  steer: false,
  recall: "before-handoff",
  interruptScope: "session-and-task-jobs",
  commandIdentity: true,
  shellPrompt: true,
};
const v2: PromptDeliveryCapability = {
  queue: "native",
  steer: true,
  recall: "native-pending",
  interruptScope: "session-and-attached-work",
  commandIdentity: false,
  shellPrompt: false,
};

test("non-human custody includes all attributed input, not just expiring automation", () => {
  const origin = {
    kind: "peer" as const,
    senderSessionID: "tstv1-sender",
    label: "From Sender",
    messageKind: "message" as const,
  };
  assertEquals(isNonHumanPrompt({}), false);
  assertEquals(isNonHumanPrompt({ origin }), true);
  assertEquals(stopCancelledFact({ origin }), {
    type: "withdrawn",
    by: "native-cancel",
  });
  assertEquals(
    observedAbsenceFact({
      origin,
      state: { phase: "accepted", evidence: "native-inbox" },
    }),
    { type: "withdrawn", by: "native-cancel" },
  );
});

test("peer admission deduplicates before effects, conflicts across senders, and respects Stop custody", async () => {
  await using f = await composed(
    v2,
    () => Promise.reject(Error("must not POST")),
  );
  const sessionID = "tstv1-parent", messageID = "msg_12345678901234567890";
  f.index.upsertMetadata(metadata(sessionID, "idle"));
  const input = {
    sessionID,
    messageID,
    text: "peer",
    fingerprint: "same",
    delivery: "queue" as const,
    selection: {},
    origin: {
      kind: "peer" as const,
      senderSessionID: "tstv1-sender",
      label: "From Sender",
      messageKind: "message" as const,
      idempotencyKey: "once",
    },
  };
  const frames: unknown[] = [];
  const stop = f.ledger.open(() => ({ selected: sessionID }) as never).listen((
    frame,
  ) => frames.push(frame));
  f.ledger.beginStop(sessionID);
  try {
    const result = f.db.write((tx) => f.ledger.admitPeerPromptInTx(input, tx));
    assertEquals(result.state, { phase: "withdrawn", by: "native-cancel" });
    assertEquals(f.store.get(sessionID, messageID)?.payloadRef, null);
    assertEquals((frames.at(-1) as { settled: unknown }).settled, [{
      messageID,
      state: result.state,
    }]);
    const frameCount = frames.length;
    const again = f.db.write((tx) =>
      f.ledger.admitPeerPromptInTx({
        ...input,
        messageID: "msg_12345678901234567891",
      }, tx)
    );
    assertEquals(again, { ...result, deduplicated: true });
    assertEquals(frames.length, frameCount);
    assertThrows(() =>
      f.db.write((tx) =>
        f.ledger.admitPeerPromptInTx({ ...input, fingerprint: "different" }, tx)
      )
    );
    assertThrows(() =>
      f.db.write((tx) =>
        f.ledger.admitPeerPromptInTx({
          ...input,
          origin: { ...input.origin, senderSessionID: "tstv1-other" },
        }, tx)
      )
    );
    assertEquals(
      await f.rpc.prepare("session.outbox.recall", { sessionID, messageID })
        .run(),
      { recalled: false },
    );
    assertEquals(
      await f.rpc.prepare("session.outbox.stopped", { sessionID }).run(),
      [],
    );
    assertEquals(
      f.ledger.peerMessageStatus(sessionID, messageID, "tstv1-other"),
      null,
    );
    assertEquals(
      f.ledger.peerMessageStatus(sessionID, messageID, "tstv1-sender"),
      result,
    );
    assertEquals(
      await f.ledger.checkPeerMessage(
        sessionID,
        messageID,
        "tstv1-sender",
        new AbortController().signal,
      ),
      result,
    );
  } finally {
    stop();
    f.ledger.finishStop(sessionID);
  }
});

for (
  const scenario of ["staged", "late-staged", "archived", "subagent"] as const
) {
  test(`peer two-stage branch admission: ${scenario}`, async () => {
    const sessionID = "tstv1-peer", messageID = "msg_12345678901234567890";
    const called = Promise.withResolvers<void>();
    let posts = 0, reads = 0;
    await using f = await composed(v2, () => Promise.reject(Error("unused")), {
      prompt: {
        delivery: v2,
        fencedPreflight: true,
        async prompt(input, operation) {
          try {
            await operation!.beforeEffect();
            await operation!.beforePrompt?.();
            posts++;
            return { messageID: input.messageID!, state: "queued" };
          } finally {
            called.resolve();
          }
        },
        abort: () => Promise.resolve(),
      },
    });
    f.native.core.getSession = () => {
      reads++;
      return Promise.resolve({
        id: sessionID,
        title: "Peer",
        directory: "/repo",
        projectID: "p",
        archived: scenario === "archived",
        time: { created: 1, updated: 1 },
        ...(scenario === "subagent" ? { parentID: "tstv1-parent" } : {}),
        ...(scenario === "staged" || scenario === "late-staged" && reads >= 2
          ? { revert: { boundaryID: "old", messageIDs: [], files: [] } }
          : {}),
      });
    };
    f.index.upsertMetadata({
      ...metadata(sessionID, "idle"),
      ...(scenario === "subagent" ? { parentID: "tstv1-parent" } : {}),
    });
    const frames: { settled?: unknown }[] = [];
    const unlisten = f.ledger.open(() => ({ selected: sessionID }) as never)
      .listen((frame) => {
        if (frame.t === "session.outbox") frames.push(frame);
      });
    f.db.write((tx) =>
      f.ledger.admitPeerPromptInTx({
        sessionID,
        messageID,
        delivery: "queue",
        fingerprint: "peer",
        text: "Peer body",
        selection: {},
        origin: {
          kind: "peer",
          senderSessionID: "tstv1-sender",
          label: "From Sender",
          messageKind: "message",
        },
      }, tx)
    );
    f.start();
    const state = await until(
      () => f.store.get(sessionID, messageID)?.state,
      (state) => state?.phase === "settled" || state?.phase === "accepted",
    );
    assertEquals(
      state?.phase,
      scenario === "subagent" ? "accepted" : "settled",
    );
    assertEquals(posts, scenario === "subagent" ? 1 : 0);
    if (scenario !== "subagent") {
      assertEquals(f.store.get(sessionID, messageID)?.payloadRef, null);
      assertEquals((frames.at(-1)?.settled as unknown[])?.length, 1);
    }
    if (scenario === "late-staged" || scenario === "subagent") {
      await called.promise;
    }
    unlisten();
  });
}

test("peer target preparation shares session admission, preserves selection, and Stop publishes local withdrawals", async () => {
  await using f = await composed(
    v2,
    () => Promise.reject(Error("must not POST")),
  );
  const sessionID = "tstv1-parent", messageID = "msg_12345678901234567890";
  f.index.upsertMetadata(metadata(sessionID, "idle"));
  const selection = {
    agent: "worker",
    model: { provider: "fixture", model: "scripted" },
    variant: "high",
  };
  f.native.core.getSession = () =>
    Promise.resolve({
      id: sessionID,
      title: "Peer",
      directory: "/repo",
      projectID: "p",
      time: { created: 1, updated: 1 },
      archived: false,
      selection,
    });
  assertEquals(await f.ledger.preparePeerTarget(sessionID), selection);
  const frames: unknown[] = [];
  const stop = f.ledger.open(() => ({ selected: sessionID }) as never).listen((
    frame,
  ) => frames.push(frame));
  f.db.write((tx) =>
    f.ledger.admitPeerPromptInTx({
      sessionID,
      messageID,
      delivery: "queue",
      fingerprint: "peer",
      text: "Body",
      selection,
      origin: {
        kind: "peer",
        senderSessionID: "tstv1-sender",
        label: "From Sender",
        messageKind: "message",
      },
    }, tx)
  );
  await f.ledger.stopPending(sessionID);
  assertEquals(f.store.get(sessionID, messageID)?.state, {
    phase: "withdrawn",
    by: "native-cancel",
  });
  assert(
    frames.some((frame) =>
      JSON.stringify(frame).includes('"settled":[{"messageID":"' + messageID)
    ),
  );
  assertEquals(
    await f.rpc.prepare("session.outbox.input", { sessionID, messageID }).run(),
    null,
  );
  stop();
});

test("pending fences expire at a bounded deadline and only in-flight handoffs are recallable", () => {
  assertEquals(isFencedPendingActive(undefined, 10), false);
  assertEquals(isFencedPendingActive(10, 10), true);
  assertEquals(isFencedPendingActive(10, 11), false);
  for (const evidence of ["in-flight", "acknowledged"] as const) {
    assertEquals(
      ledgerRecallable({ phase: "handed", evidence }, {
        idle: false,
        delivery: v1,
      }),
      evidence === "in-flight",
    );
  }
});

test("Stop fences late admission, suppresses dispatch during abort and interrupts only its parent", async () => {
  const aborted: string[] = [];
  await using f = await composed(v2, () => {
    throw Error("must not POST");
  }, {
    prompt: {
      delivery: v2,
      prompt: () => {
        throw Error("must not POST");
      },
      abort: async (id) => {
        aborted.push(id);
        await f.rpc.prepare("session.outbox.enqueue", {
          sessionID: id,
          messageID: "msg_12345678901234567891",
          mode: "normal",
          parts: [{ kind: "text", text: "raced during abort" }],
        }).run();
      },
    },
  });
  const sessionID = "tstv1-parent";
  registerPrompt(f.rpc, undefined, f.ledger);
  f.index.upsertMetadata(metadata(sessionID, "idle"));
  f.index.upsertMetadata({
    ...metadata("tstv1-child", "busy"),
    parentID: sessionID,
  });
  f.start();
  const messageID = "msg_12345678901234567890";
  await f.rpc.prepare("session.abort", {
    sessionID,
    recoverOutbox: true,
    pendingMessageIDs: [messageID],
  }).run();
  await f.rpc.prepare("session.outbox.enqueue", {
    sessionID,
    messageID,
    mode: "normal",
    parts: [{ kind: "text", text: "late" }],
  }).run();
  const stopped = await f.rpc.prepare("session.outbox.stopped", { sessionID })
    .run();
  assertEquals(stopped, ["msg_12345678901234567891", messageID]);
  assertEquals(aborted, [sessionID]);
});

for (const previous of [0, 2]) {
  for (const failure of ["get", "live", "withdraw"] as const) {
    test(`beginStop restores ${previous} barriers after ${failure} setup failure`, async () => {
      const delivered = Promise.withResolvers<string>();
      await using f = await composed(v2, (input) => {
        delivered.resolve(input.messageID!);
        return Promise.resolve({
          messageID: input.messageID!,
          state: "started",
        });
      });
      const sessionID = "tstv1-parent";
      f.index.upsertMetadata(metadata(sessionID, "idle"));
      for (let i = 0; i < previous; i++) f.ledger.beginStop(sessionID);
      const originalGet = PromptLedgerStore.prototype.get;
      const originalLive = PromptLedgerStore.prototype.live;
      const originalWithdraw = f.ledger.withdrawAutomation;
      function failSetup(): never {
        throw Error("stop setup unavailable");
      }
      try {
        if (failure === "get") PromptLedgerStore.prototype.get = failSetup;
        if (failure === "live") PromptLedgerStore.prototype.live = failSetup;
        if (failure === "withdraw") f.ledger.withdrawAutomation = failSetup;
        assertThrows(
          () => f.ledger.beginStop(sessionID, ["msg_12345678901234567890"]),
          Error,
          "stop setup unavailable",
        );
      } finally {
        PromptLedgerStore.prototype.get = originalGet;
        PromptLedgerStore.prototype.live = originalLive;
        f.ledger.withdrawAutomation = originalWithdraw;
      }
      f.start();
      if (previous) {
        f.ledger.finishStop(sessionID);
        const heldID = "msg_12345678901234567891";
        await f.rpc.prepare("session.outbox.enqueue", {
          sessionID,
          messageID: heldID,
          mode: "normal",
          parts: [{ kind: "text", text: "still stopped" }],
        }).run();
        assertEquals(f.store.get(sessionID, heldID)?.state.phase, "settled");
        f.ledger.finishStop(sessionID);
      }
      const messageID = "msg_12345678901234567892";
      await f.rpc.prepare("session.outbox.enqueue", {
        sessionID,
        messageID,
        mode: "normal",
        parts: [{ kind: "text", text: "recovered" }],
      }).run();
      assert(f.store.get(sessionID, messageID)?.state.phase !== "settled");
      assertEquals(await delivered.promise, messageID);
    });
  }
}

for (const action of ["stop", "recall"] as const) {
  for (const attempted of [false, true]) {
    test(`${action} joins ${attempted ? "post" : "pre"}-POST handoff without losing custody`, async () => {
      const entered = Promise.withResolvers<void>();
      const withdrawn: string[] = [];
      let posts = 0;
      await using f = await composed(v2, () => {
        throw Error("unused");
      }, {
        prompt: {
          delivery: v2,
          prompt: async (input, operation) => {
            await operation?.beforeEffect();
            if (attempted) {
              posts++;
              operation?.progress({
                phase: "running",
                code: "prompt-attempted",
              });
            }
            entered.resolve();
            await new Promise<void>((_resolve, reject) => {
              operation!.signal.addEventListener(
                "abort",
                () => reject(operation!.signal.reason),
                { once: true },
              );
            });
            return { messageID: input.messageID!, state: "queued" };
          },
          abort: () => Promise.resolve(),
          withdraw: (_id, message) => {
            withdrawn.push(message);
            return Promise.resolve({ state: "withdrawn" });
          },
        },
      });
      const sessionID = "tstv1-parent", messageID = "msg_12345678901234567890";
      f.index.upsertMetadata(metadata(sessionID, "idle"));
      await f.rpc.prepare("session.outbox.enqueue", {
        sessionID,
        messageID,
        mode: "normal",
        parts: [{ kind: "text", text: "held" }],
      }).run();
      f.start();
      await entered.promise;
      if (action === "stop") await f.ledger.stopPending(sessionID);
      else {assertEquals(
          await f.rpc.prepare("session.outbox.recall", { sessionID, messageID })
            .run(),
          { recalled: true },
        );}
      assertEquals(posts, attempted ? 1 : 0);
      assertEquals(withdrawn, attempted ? [messageID] : []);
      assertEquals(
        f.store.get(sessionID, messageID)?.state.phase,
        action === "stop" ? "settled" : "withdrawn",
      );
    });
  }
}

for (const action of ["stop", "recall"] as const) {
  for (const result of ["queued", "started"] as const) {
    test(`${action} honors a late ${result} receipt after handoff cancellation`, async () => {
      const entered = Promise.withResolvers<void>();
      const withdrawn: string[] = [];
      await using f = await composed(v2, () => {
        throw Error("unused");
      }, {
        prompt: {
          delivery: v2,
          prompt: async (input, operation) => {
            await operation?.beforeEffect();
            operation?.progress({ phase: "running", code: "prompt-attempted" });
            entered.resolve();
            await new Promise<void>((resolve) =>
              operation!.signal.addEventListener("abort", () => resolve(), {
                once: true,
              })
            );
            return { messageID: input.messageID!, state: result };
          },
          abort: () => Promise.resolve(),
          withdraw: (_id, message) => {
            withdrawn.push(message);
            return Promise.resolve({ state: "withdrawn" });
          },
        },
      });
      const sessionID = "tstv1-parent", messageID = "msg_12345678901234567890";
      f.index.upsertMetadata(metadata(sessionID, "idle"));
      await f.rpc.prepare("session.outbox.enqueue", {
        sessionID,
        messageID,
        mode: "normal",
        parts: [{ kind: "text", text: "held" }],
      }).run();
      f.start();
      await entered.promise;
      if (action === "stop") await f.ledger.stopPending(sessionID);
      else {assertEquals(
          await f.rpc.prepare("session.outbox.recall", { sessionID, messageID })
            .run(),
          { recalled: result !== "started" },
        );}
      assertEquals(withdrawn, result === "queued" ? [messageID] : []);
      assertEquals(
        f.store.get(sessionID, messageID)?.state.phase,
        result === "started"
          ? "started"
          : action === "stop"
          ? "settled"
          : "withdrawn",
      );
    });
  }
}

test("multi-item native recall withdraws every accepted item and local remainder", async () => {
  const withdrawn: string[] = [];
  await using f = await composed(v2, () => {
    throw Error("unused");
  }, {
    prompt: {
      delivery: v2,
      prompt: () => {
        throw Error("unused");
      },
      abort: () => Promise.resolve(),
      withdraw: (_id, message) => {
        withdrawn.push(message);
        return Promise.resolve({ state: "withdrawn" });
      },
    },
  });
  const sessionID = "tstv1-parent";
  const ids = [0, 1, 2].map((n) => `msg_1234567890123456789${n}`);
  f.index.upsertMetadata(metadata(sessionID, "busy"));
  for (const [position, messageID] of ids.entries()) {
    await f.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: messageID }],
    }).run();
    if (position < 2) {
      f.store.apply(f.store.get(sessionID, messageID)!, {
        phase: "accepted",
        evidence: "native-inbox",
      }, { release: false });
    }
  }
  assertEquals(
    await f.rpc.prepare("session.outbox.recall", {
      sessionID,
      messageID: ids[0],
      additional: ids.slice(1),
    }).run(),
    { recalled: true },
  );
  assertEquals(withdrawn, ids.slice(0, 2));
  assertEquals(ids.map((id) => f.store.get(sessionID, id)?.state.phase), [
    "withdrawn",
    "withdrawn",
    "withdrawn",
  ]);
});

test("V2 report evidence confirms only the exact promoted reservation", function () {
  assertEquals(
    reportedPromotion({ message: "reserved", state: "started" }, "reserved"),
    true,
  );
  assertEquals(
    reportedPromotion({ message: "other", state: "started" }, "reserved"),
    false,
  );
  assertEquals(
    reportedPromotion({ message: "reserved", state: "queued" }, "reserved"),
    false,
  );
  assertEquals(reportedPromotion(undefined, "reserved"), false);
});

test("D87 borrows only the reason and identity of a retained rejection", () => {
  const record = { messageID: "failure-record" };
  const facts = { reason: "Invalid model", record, details: "Owned by ERR5" };
  assertEquals(
    retainedOutboxRejection(
      new OperationFailure(
        "rejected",
        "native.rejected",
        Error("private"),
        facts,
        "diagnostic",
      ),
    ),
    {
      code: "native.rejected",
      diagnosticID: "diagnostic",
      retry: "none",
      facts: {
        action: "session.prompt",
        reason: "Invalid model",
        record,
        outcome: "rejected",
      },
    },
  );
  assertEquals(
    retainedOutboxRejection(
      new OperationFailure(
        "unknown",
        "native.unknown",
        Error("private"),
        facts,
      ),
    ),
    undefined,
  );
  assertEquals(
    retainedOutboxRejection(
      new OperationFailure(
        "rejected",
        "attachment.missing",
        Error("private"),
        { reason: "Missing" },
      ),
    ),
    undefined,
  );
});

test("native content is a fact about exact ledger records", () => {
  const user = (inbox?: boolean, origin?: "synthetic") =>
    ({
      op: "message.upsert",
      message: {
        id: "msg_a",
        sessionID: "s",
        role: "user",
        time: { created: 1 },
        parts: [],
        ...(inbox ? { inbox: { delivery: "queue" } } : {}),
        ...(origin ? { origin } : {}),
      },
    }) as ContentOp;
  assertEquals(contentFact(user(true), v2), {
    messageID: "msg_a",
    fact: { type: "admitted", evidence: "native-inbox" },
  });
  // V2 promotion turns the pending input into history: the Recall cutoff.
  assertEquals(contentFact(user(false), v2), {
    messageID: "msg_a",
    fact: { type: "started", evidence: "native-promotion" },
  });
  // V1 records the prompt in history; its reply starts it.
  assertEquals(contentFact(user(false), v1), {
    messageID: "msg_a",
    fact: { type: "admitted", evidence: "native-history" },
  });
  assertEquals(contentFact(user(false, "synthetic"), v2), undefined);
  assertEquals(
    contentFact(
      {
        op: "message.upsert",
        message: { id: "reply", role: "assistant", replyTo: "msg_a" },
      } as unknown as ContentOp,
      v1,
    ),
    {
      messageID: "msg_a",
      fact: { type: "started", evidence: "native-reply" },
    },
  );
  assertEquals(
    contentFact({ op: "message.remove", messageID: "msg_a" }, v2),
    undefined,
  );
});

test("an adapter's receipt and failure become ledger facts", () => {
  const receipt = (state: PromptReceipt["state"], extra = {}) =>
    ({ messageID: "msg_a", state, ...extra }) as PromptReceipt;
  assertEquals(
    receiptFact("msg_a", receipt("queued", { ahead: ["notification"] })),
    {
      type: "admitted",
      evidence: "native-inbox",
      ahead: ["notification"],
    },
  );
  assertEquals(receiptFact("msg_a", receipt("accepted")), { type: "ack" });
  assertEquals(receiptFact("msg_a", receipt("started")), {
    type: "started",
    evidence: "native-promotion",
  });
  assertEquals(receiptFact("msg_a", undefined), {
    type: "lost",
    evidence: "no-receipt",
  });
  assertEquals(
    receiptFact("msg_a", { messageID: "other", state: "queued" }),
    { type: "lost", evidence: "no-receipt" },
  );
  // D119: the adapter ran it but native named no message (an opencode 2.x
  // command). It started; nothing offers it again.
  assertEquals(
    receiptFact("msg_a", { state: "unconfirmed", reason: "No message ID" }),
    { type: "started", evidence: "adapter-completed" },
  );
  const busy = new OperationFailure("rejected", "session.busy", Error("busy"));
  assertEquals(failureFact(busy, false, v2), {
    type: "deferred",
    reason: "selection-change",
  });
  assertEquals(failureFact(busy, false, v1), {
    type: "deferred",
    reason: "current-reply",
  });
  assertEquals(
    failureFact(
      new OperationFailure("rejected", "native.rejected", Error("x"), {
        reason: "Invalid model",
      }),
      true,
      v2,
    ),
    { type: "refused", reason: "Invalid model" },
  );
  assertEquals(
    failureFact(
      new OperationFailure("unavailable", "native.down", Error("x")),
      false,
      v2,
    ),
    { type: "deferred", reason: "session-unavailable" },
  );
  assertEquals(
    failureFact(
      new OperationFailure("unavailable", "native.down", Error("x")),
      true,
      v2,
    ),
    { type: "lost", evidence: "no-receipt" },
  );
  assertEquals(failureFact(new Error("socket"), true, v2), {
    type: "lost",
    evidence: "no-receipt",
  });
});

test("the enqueue receipt owns the input before the native send and Recall retires that same identity", async () => {
  const db = new OtkDb(await fixture(), [promptLedgerMigrations], {
    busyms: 5000,
  });
  const native = stub({
    prompt: {
      prompt: () => {
        throw new Error("session is not ready");
      },
      abort: () => Promise.resolve(),
    },
  });
  const rpc = new RpcRegistry(native, db);
  const ledger = new PromptLedger(rpc, new IndexStore());
  const sessionID = "tstv1-queued";
  const messageID = "msg_12345678901234567890";
  const parts = [{ kind: "text" as const, text: "not-yet-sent" }, {
    kind: "file" as const,
    source: "upload" as const,
    name: "proof.txt",
    mime: "text/plain",
    dataBase64: btoa("Private queued bytes"),
  }];
  try {
    const payload = { sessionID, messageID, mode: "normal", parts };
    const enqueue = rpc.prepare("session.outbox.enqueue", payload);
    assertEquals(await enqueue.run(), {
      messageID,
      state: { phase: "admitted" },
    });
    const [item] = ledger.frame(sessionID).items;
    const status = () =>
      rpc.prepare("session.outbox.status", { sessionID, messageID }).run();
    assertEquals(await status(), { state: { phase: "admitted" }, item });
    assertEquals(item.recallable, true);
    assertEquals(item.parts, [parts[0], {
      kind: "file",
      source: "queued-upload",
      name: "proof.txt",
      mime: "text/plain",
    }]);
    assertEquals(
      await rpc.prepare("session.outbox.recall", { sessionID, messageID })
        .run(),
      { recalled: true },
    );
    assertEquals(ledger.frame(sessionID).items, []);
    assertEquals((await status() as OutboxStatus)?.item, undefined);
    assertEquals(await enqueue.run(), {
      messageID,
      state: { phase: "withdrawn", by: "recall" },
    });
    // A replayed Recall finds its own completed withdrawal.
    assertEquals(
      await rpc.prepare("session.outbox.recall", { sessionID, messageID })
        .run(),
      { recalled: true },
    );
  } finally {
    ledger.close();
    await db.close();
  }
});

test("Stop returns only the shared unstarted queue, leaving handed, unknown and failed input alone", async () => {
  const db = new OtkDb(await fixture(), [promptLedgerMigrations], {
    busyms: 5000,
  });
  const native = stub({
    prompt: {
      prompt: () => {
        throw new Error("not dispatched");
      },
      abort: () => Promise.resolve(),
    },
  });
  const rpc = new RpcRegistry(native, db);
  const ledger = new PromptLedger(rpc, new IndexStore());
  const store = new PromptLedgerStore<LedgerState>(db);
  const sessionID = "tstv1-shared";
  const states: (LedgerState | undefined)[] = [
    undefined,
    { phase: "handed", evidence: "in-flight" },
    { phase: "unknown", evidence: "no-receipt" },
    { phase: "settled", result: "failed", reason: "prior outcome" },
    { phase: "waiting", reason: "consent" },
    undefined,
  ];
  const ids = states.map((_, i) => `msg_1234567890123456789${i}`);
  try {
    for (const [i, state] of states.entries()) {
      const messageID = ids[i];
      await rpc.prepare("session.outbox.enqueue", {
        sessionID,
        messageID,
        mode: "normal",
        parts: [{ kind: "text", text: state?.phase ?? "admitted" }],
      }).run();
      if (state) {
        store.apply(store.get(sessionID, messageID)!, state, {
          release: false,
          ...(state.phase === "waiting" ? { bind: "boundary" } : {}),
        });
      }
    }
    await ledger.stopPending(sessionID);
    const stopped = () =>
      rpc.prepare("session.outbox.stopped", { sessionID }).run();
    assertEquals(await stopped(), [ids[0], ids[4], ids[5]]);
    const recalled = await rpc.prepare("session.outbox.recall", {
      sessionID,
      messageID: ids[0],
      additional: [ids[4], ids[5]],
    }).run();
    assertEquals(recalled, { recalled: true });
    assertEquals(await stopped(), []);
    assertEquals(
      ledger.frame(sessionID).items.map((
        { messageID, state },
      ) => [messageID, state]),
      [[ids[1], states[1]], [ids[2], states[2]], [ids[3], states[3]]],
    );
  } finally {
    ledger.close();
    await db.close();
  }
});

test("2.240 Check send retains verified absence for Recall, never offers a resend", async () => {
  const db = new OtkDb(await fixture(), [promptLedgerMigrations], {
    busyms: 5000,
  });
  const sessionID = "tstv1-queued", messageID = "msg_12345678901234567890";
  const target = { sessionID, messageID };
  const parts = [{ kind: "text" as const, text: "the retained prompt" }];
  const reads: string[][] = [];
  let evidence: PromptEvidence = { state: "unavailable" }, mutations = 0;
  const native = stub({
    prompt: {
      prompt: () => {
        mutations++;
        throw new Error("Checking cannot send input");
      },
      abort: () => Promise.resolve(),
      checkSubmission: (sessionID, messageID) => {
        reads.push([sessionID, messageID]);
        return Promise.resolve(evidence);
      },
    },
  });
  const rpc = new RpcRegistry(native, db);
  const store = new PromptLedgerStore<LedgerState>(db);
  const ledger = new PromptLedger(rpc, new IndexStore());
  const check = () => rpc.prepare("session.outbox.check", target).run();
  try {
    await rpc.prepare("session.outbox.enqueue", {
      ...target,
      mode: "normal",
      parts,
    }).run();
    store.apply(store.get(sessionID, messageID)!, {
      phase: "unknown",
      evidence: "no-receipt",
    }, { release: false });
    assertEquals(ledger.frame(sessionID).items[0].checkable, true);
    assertEquals(await check(), { state: "unavailable" });
    const unknown: LedgerState = { phase: "unknown", evidence: "no-receipt" };
    assertEquals(ledger.frame(sessionID).items[0].state, unknown);
    evidence = { state: "unsupported" };
    assertEquals(await check(), evidence);
    assertEquals(ledger.frame(sessionID).items[0].state, unknown);
    evidence = { state: "absent" };
    assertEquals(await check(), evidence);
    const [row] = ledger.frame(sessionID).items;
    assertEquals([row.state, row.recallable, row.resendable], [
      {
        phase: "settled",
        result: "failed",
        reason: "The prompt was not found in the native session.",
      },
      true,
      undefined,
    ]);
    assertEquals(row.parts, parts);
    assertEquals(await check(), evidence);
    assertEquals(reads, [[sessionID, messageID], [sessionID, messageID], [
      sessionID,
      messageID,
    ]]);
    assertEquals(await rpc.prepare("session.outbox.retry", target).run(), {
      queued: false,
    });
    assertEquals(await rpc.prepare("session.outbox.recall", target).run(), {
      recalled: true,
    });
    assertEquals(store.get(sessionID, messageID)?.state, {
      phase: "withdrawn",
      by: "recall",
    });
    assertEquals(mutations, 0);
  } finally {
    ledger.close();
    await db.close();
  }
});

/** A connected single-instance composition with a scripted native port. */
async function composed(
  delivery: PromptDeliveryCapability,
  port: (input: PromptInput) => Promise<PromptReceipt>,
  extra: Partial<Harness["capabilities"]> = {},
) {
  const db = new OtkDb(await fixture(), [
    sessionOwnersMigrations,
    promptLedgerMigrations,
    pluginPolicyMigrations,
  ], {
    busyms: 5000,
  });
  const native = stub({
    prompt: {
      delivery,
      prompt: (input) => port(input),
      abort: () => Promise.resolve(),
    },
    ...extra,
  });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, native);
  instances.default.connectionState = "connected";
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const rpc = new RpcRegistry(native, db);
  const index = new IndexStore();
  index.bindProjectOwners(ownership, "host");
  const ledger = new PromptLedger(rpc, index);
  rpc.bindSessions(instances, ownership);
  const lane = {
    listenSessionEffectSettled() {
      return function unlistenSessionEffectSettled() {};
    },
    sessionEffectPending: () => false,
    sessionEffect: (
      _principal: string,
      _id: string,
      _signal: AbortSignal,
      run: (wait: <R>(ready: Promise<R>) => Promise<R>) => Promise<unknown>,
    ) => run((ready) => ready),
  } as unknown as RequestCoordinator;
  return {
    db,
    native,
    instances,
    rpc,
    index,
    ledger,
    store: new PromptLedgerStore<LedgerState>(db),
    start: () => ledger.start(lane, "local"),
    async [Symbol.asyncDispose]() {
      ledger.close();
      await db.close();
    },
  };
}

function metadata(id: string, status: "idle" | "busy", pending: string[] = []) {
  return {
    id,
    directory: "/authoritative",
    projectID: "project",
    title: "T",
    timeCreated: 1,
    timeUpdated: Date.now(),
    archived: false,
    status,
    activityAuthority: "current" as const,
    activity: { completion: { pending } },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

async function until<T>(read: () => T, done: (value: T) => boolean) {
  for (let i = 0; i < 200; i++) {
    const value = read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return read();
}

test("2.249 V2: Queue prompts reach native admission in order while helpers keep the session busy", async () => {
  const posts: string[] = [];
  await using app = await composed(v2, (input) => {
    posts.push(`${input.messageID}:${input.delivery}`);
    return Promise.resolve({
      messageID: input.messageID!,
      state: "queued",
      ahead: ["notification"],
    });
  });
  const sessionID = "tstv1-busy";
  app.index.upsertMetadata(metadata(sessionID, "busy", ["helper"]));
  const ids = ["msg_aaaaaaaaaaaaaaaaaaaaaa", "msg_bbbbbbbbbbbbbbbbbbbbbb"];
  for (const messageID of ids) {
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      delivery: "idle",
      parts: [{ kind: "text", text: messageID }],
    }).run();
  }
  app.start();
  const states = await until(
    () => ids.map((id) => app.store.get(sessionID, id)?.state.phase),
    (phases) => phases.every((phase) => phase === "accepted"),
  );
  assertEquals(states, ["accepted", "accepted"]);
  assertEquals(posts, ids.map((id) => `${id}:queue`));
  assertEquals(app.store.get(sessionID, ids[0])?.state, {
    phase: "accepted",
    evidence: "native-inbox",
    ahead: ["notification"],
  });
  // Native admission is not start: the input stays for Copy and Recall.
  assert(app.store.get(sessionID, ids[0])?.payloadRef);
  app.ledger.content(sessionID, {
    op: "message.upsert",
    message: {
      id: ids[0],
      sessionID,
      role: "user",
      time: { created: 1 },
      parts: [],
    },
  });
  assertEquals(app.store.get(sessionID, ids[0])?.state, {
    phase: "started",
    evidence: "native-promotion",
  });
  assertEquals(app.store.get(sessionID, ids[0])?.payloadRef, null);
  assertEquals(posts.length, 2);
});

test("V1 holds a Queue prompt with its named limit, then hands it once at a qualified idle", async () => {
  const posts: string[] = [];
  await using app = await composed(v1, (input) => {
    posts.push(`${input.messageID}:${input.delivery}`);
    return Promise.resolve({ messageID: input.messageID!, state: "accepted" });
  });
  const sessionID = "tstv1-held", messageID = "msg_cccccccccccccccccccccc";
  app.index.upsertMetadata(metadata(sessionID, "busy", ["helper"]));
  await app.rpc.prepare("session.outbox.enqueue", {
    sessionID,
    messageID,
    mode: "normal",
    parts: [{ kind: "text", text: "after the reply" }],
  }).run();
  app.start();
  const held = await until(
    () => app.store.get(sessionID, messageID)?.state,
    (state) => state?.phase === "waiting",
  );
  assertEquals(held, { phase: "waiting", reason: "current-reply" });
  assertEquals(
    ledgerLabel(app.ledger.frame(sessionID).items[0].state),
    "Sends when the current reply finishes (opencode 1.x can't queue). Recall works until then.",
  );
  assertEquals(posts, []);
  app.index.upsertMetadata(metadata(sessionID, "idle"));
  const acknowledged = await until(
    () => app.store.get(sessionID, messageID)?.state,
    (state) => state?.phase === "handed" && state.evidence === "acknowledged",
  );
  assertEquals(acknowledged, { phase: "handed", evidence: "acknowledged" });
  assertEquals(posts, [`${messageID}:idle`]);
  app.ledger.content(sessionID, {
    op: "message.upsert",
    message: {
      id: messageID,
      sessionID,
      role: "user",
      time: { created: 1 },
      parts: [],
    },
  });
  assertEquals(app.store.get(sessionID, messageID)?.state, {
    phase: "accepted",
    evidence: "native-history",
  });
  app.index.upsertMetadata(metadata(sessionID, "busy"));
  await until(() => posts.length, () => false);
  assertEquals(posts.length, 1);
});

test("a command and a shell record go to their own ports at once, while a reply runs", async () => {
  const posts: string[] = [];
  await using app = await composed(v1, (input) => {
    posts.push(`prompt:${input.messageID}`);
    return Promise.resolve({ messageID: input.messageID!, state: "accepted" });
  }, {
    commands: {
      command: (input) => {
        posts.push(`command:${input.command}:${input.arguments}`);
        return Promise.resolve({
          messageID: input.messageID!,
          state: "started",
        });
      },
      listCommands: () => Promise.resolve([]),
    },
    shell: {
      shell: (input) => {
        posts.push(`shell:${input.command}`);
        return Promise.resolve({
          messageID: input.messageID!,
          state: "started",
        });
      },
    },
  });
  const sessionID = "tstv1-busy";
  // A reply runs: V1 would hold a Queue prompt, but not these.
  app.index.upsertMetadata(metadata(sessionID, "busy"));
  const command = "msg_cmdcmdcmdcmdcmdcmdcmdcm";
  const shell = "msg_shshshshshshshshshshsh";
  await app.rpc.prepare("session.outbox.enqueue", {
    sessionID,
    messageID: command,
    kind: "command",
    command: "review",
    arguments: "the diff",
  }).run();
  await app.rpc.prepare("session.outbox.enqueue", {
    sessionID,
    messageID: shell,
    kind: "shell",
    command: "ls -la",
  }).run();
  app.start();
  const phases = await until(
    () =>
      [command, shell].map((id) => app.store.get(sessionID, id)?.state.phase),
    (value) => value.every((phase) => phase === "started"),
  );
  assertEquals(phases, ["started", "started"]);
  assertEquals(posts, ["command:review:the diff", "shell:ls -la"]);
  assertEquals(app.store.get(sessionID, command)?.kind, "command");
  // Started input is released; nothing is sent twice.
  assertEquals(app.store.get(sessionID, command)?.payloadRef, null);
  await until(() => posts.length, () => false);
  assertEquals(posts.length, 2);
});

test("ledger input parsing shares the command and shell parsers", () => {
  const id = "msg_12345678901234567890";
  assertEquals(
    ledgerInput({
      sessionID: "tstv1-s",
      messageID: id,
      kind: "command",
      command: "review",
      skill: { name: "reviewer" },
      arguments: "now",
    }),
    {
      sessionID: "tstv1-s",
      messageID: id,
      kind: "command",
      command: "review",
      skill: { name: "reviewer" },
      arguments: "now",
      parts: [],
    },
  );
  assertEquals(
    ledgerInput({
      sessionID: "tstv1-s",
      messageID: id,
      kind: "shell",
      command: "ls",
    }),
    {
      sessionID: "tstv1-s",
      messageID: id,
      kind: "shell",
      command: "ls",
    },
  );
  assertEquals<unknown>(
    jsonValue({ a: 1, b: undefined, c: { d: undefined } }),
    {
      a: 1,
      c: {},
    },
  );
  assertThrows(() =>
    ledgerInput({ sessionID: "tstv1-s", messageID: id, kind: "other" })
  );
  assertThrows(() =>
    ledgerInput({
      sessionID: "tstv1-s",
      messageID: "bad",
      kind: "shell",
      command: "ls",
    })
  );
});

test("D119: native's record is the bubble of a handed command or shell command it does not keep as a prompt", () => {
  const command = (state: LedgerState) => ({ kind: "command" as const, state });
  const handed: LedgerState = { phase: "handed", evidence: "in-flight" };
  const started: LedgerState = {
    phase: "started",
    evidence: "adapter-completed",
  };
  assertEquals(nativeBubble(command(handed), v2), true);
  assertEquals(nativeBubble(command(started), v2), true);
  // The record's own bubble: before handoff, after a failure, when unknown,
  // on an adapter that keeps the ID, and for every prompt or shell command.
  assertEquals(nativeBubble(command({ phase: "admitted" }), v2), false);
  assertEquals(
    nativeBubble(
      command({ phase: "settled", result: "failed", reason: "refused" }),
      v2,
    ),
    false,
  );
  assertEquals(
    nativeBubble(command({ phase: "unknown", evidence: "no-receipt" }), v2),
    false,
  );
  assertEquals(nativeBubble(command(started), v1), false);
  // A shell command native records as its own activity (2.x) yields too.
  assertEquals(nativeBubble({ kind: "shell", state: handed }, v2), true);
  assertEquals(nativeBubble({ kind: "shell", state: handed }, v1), false);
  assertEquals(nativeBubble({ kind: "prompt", state: started }, v2), false);
});

// Addendum 4, rule 3: a returned no-admission blocker is a deferral, never a
// failure, and only a native blocker is remembered apart from the shown reason.
test("a blocked handoff is a deferral with its named wait", () => {
  assertEquals(
    receiptFact("msg_a", {
      state: "blocked",
      messageID: "msg_a",
      blocker: "selection-needs-idle",
    }),
    { type: "deferred", reason: "selection-change" },
  );
  assertEquals(
    receiptFact("msg_a", {
      state: "blocked",
      messageID: "msg_a",
      blocker: "native-busy",
    }),
    { type: "deferred", reason: "current-reply" },
  );
  assertEquals(blockedReason("native-busy"), "current-reply");
  assertEquals(
    remembersBlocker({ type: "deferred", reason: "selection-change" }),
    true,
  );
  assertEquals(
    remembersBlocker({ type: "deferred", reason: "branch-check" }),
    false,
  );
  assertEquals(remembersBlocker({ type: "ack" }), false);
});

test("only an inbox item leaving or a promotion can clear an inbox blocker", () => {
  const user = (inbox?: boolean): ContentOp => ({
    op: "message.upsert",
    message: {
      id: "msg_x",
      sessionID: "s",
      role: "user",
      time: { created: 1 },
      parts: [],
      ...(inbox ? { inbox: { delivery: "queue" as const } } : {}),
    },
  });
  assertEquals(inboxCleared({ op: "message.remove", messageID: "x" }), true);
  assertEquals(inboxCleared(user()), true);
  assertEquals(inboxCleared(user(true)), false);
  assertEquals(inboxCleared({ op: "todo.set", items: [] }), false);
});

/** A V2 port that refuses a selection change until native is quiet. */
function selectionPort(world: { busy: boolean; posts: string[] }) {
  return (input: PromptInput) => {
    if (world.busy) {
      return Promise.resolve({
        state: "blocked" as const,
        messageID: input.messageID!,
        blocker: "selection-needs-idle" as const,
      });
    }
    world.posts.push(input.messageID!);
    return Promise.resolve({
      messageID: input.messageID!,
      state: "queued" as const,
    });
  };
}

test("2.275: a held selection change is not re-handed when a permission is asked and settles", async () => {
  const world = { busy: true, posts: [] as string[] };
  let handoffs = 0;
  const port = selectionPort(world);
  await using app = await composed(v2, (input) => {
    handoffs++;
    return port(input) as Promise<PromptReceipt>;
  });
  const sessionID = "tstv1-2275", messageID = "msg_22752275227522752275";
  app.index.upsertMetadata(metadata(sessionID, "busy"));
  await app.rpc.prepare("session.outbox.enqueue", {
    sessionID,
    messageID,
    mode: "normal",
    variant: "low",
    selectionEdits: ["variant"],
    parts: [{ kind: "text", text: "after the reply" }],
  }).run();
  app.start();
  const held = await until(
    () => app.store.get(sessionID, messageID)?.state,
    (state) => state?.phase === "waiting",
  );
  assertEquals(held, { phase: "waiting", reason: "selection-change" });
  assertEquals(handoffs, 1);
  // A permission is asked and settled three times while the reply runs.
  for (let round = 0; round < 3; round++) {
    app.index.upsertMetadata({
      ...metadata(sessionID, "busy"),
      attention: {
        permissions: 1,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    await until(() => handoffs, () => false);
    app.index.upsertMetadata(metadata(sessionID, "busy"));
    await until(() => handoffs, () => false);
  }
  assertEquals(handoffs, 1);
  assertEquals(world.posts, []);
  assertEquals(app.store.get(sessionID, messageID)?.state.phase, "waiting");
  // The reply ends: exactly one handoff, which native admits.
  world.busy = false;
  app.index.upsertMetadata(metadata(sessionID, "idle"));
  const accepted = await until(
    () => app.store.get(sessionID, messageID)?.state,
    (state) => state?.phase === "accepted",
  );
  assertEquals(accepted?.phase, "accepted");
  assertEquals(handoffs, 2);
  assertEquals(world.posts, [messageID]);
});

test("a restarted ledger hands a restored selection wait once when the session is already idle", async () => {
  const world = { busy: false, posts: [] as string[] };
  await using app = await composed(
    v2,
    selectionPort(world) as (input: PromptInput) => Promise<PromptReceipt>,
  );
  const sessionID = "tstv1-restart", messageID = "msg_restartrestartrestart";
  app.index.upsertMetadata(metadata(sessionID, "idle"));
  await app.rpc.prepare("session.outbox.enqueue", {
    sessionID,
    messageID,
    mode: "normal",
    parts: [{ kind: "text", text: "held before the restart" }],
  }).run();
  // As stored by the process before the restart.
  app.store.apply(app.store.get(sessionID, messageID)!, {
    phase: "waiting",
    reason: "selection-change",
  }, { release: false });
  app.start();
  await until(() => world.posts.length, (n) => n > 0);
  await until(() => world.posts.length, () => false);
  assertEquals(world.posts, [messageID]);
});

test("2.320 admitKnownLedgerSession and enqueue admit known persistent sessions without calling native identities while connecting", async () => {
  const db = new OtkDb(await fixture(), [
    promptLedgerMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  db.connection.exec(
    "CREATE TABLE task_sessions (task TEXT NOT NULL, session TEXT NOT NULL UNIQUE, position INTEGER NOT NULL, PRIMARY KEY(task, session))",
  );
  db.connection.prepare(
    "INSERT INTO task_sessions (task, session, position) VALUES (?, ?, ?)",
  ).run("t-1", "tstv1-known-db", 0);
  let identityCalls = 0;
  const native = stub({
    prompt: {
      prompt: () => Promise.reject(new Error("harness still connecting")),
      abort: () => Promise.resolve(),
    },
  });
  native.core.identities = () => {
    identityCalls++;
    return Promise.reject(new Error("harness connecting"));
  };
  const instances = InstanceRegistry.standalone(native);
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const index = new IndexStore();
  const rpc = new RpcRegistry(native, db);
  rpc.bindSessions(instances, ownership);
  const ledger = new PromptLedger(rpc, index);
  const admission = ownership.scope(instances.default.publication());
  try {
    assertEquals(
      admitKnownLedgerSession({
        sessionID: "tstv1-unknown",
        admission,
        inLedger: false,
        db,
      }),
      "unknown",
    );
    assertEquals(
      admitKnownLedgerSession({
        sessionID: "tstv1-deleted",
        admission,
        metadata: { id: "tstv1-deleted", deleted: { at: 1, how: "otk" } },
        inLedger: false,
        db,
      }),
      "rejected",
    );
    const messageID = "msg_knownpersistentsess01";
    const result = await rpc.prepare("session.outbox.enqueue", {
      sessionID: "tstv1-known-db",
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "queued while connecting" }],
    }).run();
    assertEquals(result, {
      messageID,
      state: { phase: "admitted" },
    });
    assertEquals(
      identityCalls,
      0,
      "known persistent session must enqueue without blocking on native identities()",
    );
    assertEquals(
      ownership.get("tstv1-known-db"),
      instances.default.descriptor.id,
    );
  } finally {
    ledger.close();
    await db.close();
  }
});

test("2.345: a held record projects its edited selection, never its captured context", async () => {
  const db = new OtkDb(await fixture(), [promptLedgerMigrations], {
    busyms: 5000,
  });
  const native = stub({
    prompt: {
      prompt: () => {
        throw new Error("session is not ready");
      },
      abort: () => Promise.resolve(),
    },
  });
  const rpc = new RpcRegistry(native, db);
  const ledger = new PromptLedger(rpc, new IndexStore());
  const sessionID = "tstv1-selection";
  const model = { provider: "live-provider", model: "live" };
  const parts = [{ kind: "text" as const, text: "after the revert" }];
  try {
    const send = (messageID: string, extra: Record<string, unknown>) =>
      rpc.prepare("session.outbox.enqueue", {
        sessionID,
        messageID,
        mode: "normal",
        parts,
        agent: "build",
        model,
        ...extra,
      }).run();
    await send("msg_23452345234523452345", {
      variant: "high",
      selectionEdits: ["model"],
    });
    await send("msg_23452345234523452346", { selectionEdits: [] });
    await send("msg_23452345234523452347", {
      selectionEdits: ["variant", "agent"],
    });
    assertEquals(
      ledger.frame(sessionID).items.map(({ messageID, selection }) => ({
        messageID,
        selection,
      })),
      [
        {
          messageID: "msg_23452345234523452345",
          selection: { model, selectionEdits: ["model"] },
        },
        { messageID: "msg_23452345234523452346", selection: undefined },
        {
          messageID: "msg_23452345234523452347",
          selection: { agent: "build", selectionEdits: ["agent", "variant"] },
        },
      ],
    );
  } finally {
    ledger.close();
    await db.close();
  }
});

test("2.407 handoffBlocker binds the pre-handoff activity revision and ignores non-blocker facts", () => {
  assertEquals(
    handoffBlocker({ type: "deferred", reason: "selection-change" }, 4),
    { reason: "selection-change", since: 4 },
  );
  assertEquals(
    handoffBlocker({ type: "deferred", reason: "current-reply" }, 0),
    { reason: "current-reply", since: 0 },
  );
  assertEquals(
    handoffBlocker({ type: "deferred", reason: "branch-check" }, 4),
    undefined,
  );
  assertEquals(handoffBlocker({ type: "ack" }, 4), undefined);
});

test("2.407: idle arriving while a blocked handoff is in flight retries immediately instead of stalling", async () => {
  const firstStarted = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const posts: string[] = [];
  let handoffs = 0;
  await using app = await composed(v2, async (input) => {
    handoffs++;
    if (handoffs === 1) {
      firstStarted.resolve();
      await releaseFirst.promise;
      return {
        state: "blocked",
        messageID: input.messageID!,
        blocker: "selection-needs-idle",
      } as unknown as PromptReceipt;
    }
    posts.push(input.messageID!);
    return { messageID: input.messageID!, state: "queued" };
  });
  const sessionID = "tstv1-2407race", messageID = "msg_2407race2407race2407";
  app.index.upsertMetadata(metadata(sessionID, "busy"));
  await app.rpc.prepare("session.outbox.enqueue", {
    sessionID,
    messageID,
    mode: "normal",
    variant: "low",
    selectionEdits: ["variant"],
    parts: [{ kind: "text", text: "race idle during handoff" }],
  }).run();
  app.start();
  await firstStarted.promise;
  // Session transitions to idle BEFORE the first blocked handoff resolves.
  app.index.upsertMetadata(metadata(sessionID, "idle"));
  releaseFirst.resolve();
  const accepted = await until(
    () => app.store.get(sessionID, messageID)?.state,
    (state) => state?.phase === "accepted",
  );
  assertEquals(accepted?.phase, "accepted");
  assertEquals(handoffs, 2);
  assertEquals(posts, [messageID]);
});

test("2.407: a selection-change hold clears on idle even while background jobs stay in completion.pending", async () => {
  const world = { busy: true, posts: [] as string[] };
  let handoffs = 0;
  const port = selectionPort(world);
  await using app = await composed(v2, (input) => {
    handoffs++;
    return port(input) as Promise<PromptReceipt>;
  });
  const sessionID = "tstv1-2407bg", messageID = "msg_2407bg2407bg2407bg24";
  app.index.upsertMetadata(
    metadata(sessionID, "busy", ["result:bg-shell-1", "unconfirmed-result:j2"]),
  );
  await app.rpc.prepare("session.outbox.enqueue", {
    sessionID,
    messageID,
    mode: "normal",
    variant: "low",
    selectionEdits: ["variant"],
    parts: [{ kind: "text", text: "send while bg job runs" }],
  }).run();
  app.start();
  const held = await until(
    () => app.store.get(sessionID, messageID)?.state,
    (state) => state?.phase === "waiting",
  );
  assertEquals(held, { phase: "waiting", reason: "selection-change" });
  assertEquals(handoffs, 1);

  world.busy = false;
  app.index.upsertMetadata(
    metadata(sessionID, "idle", ["result:bg-shell-1", "unconfirmed-result:j2"]),
  );
  const accepted = await until(
    () => app.store.get(sessionID, messageID)?.state,
    (state) => state?.phase === "accepted",
  );
  assertEquals(accepted?.phase, "accepted");
  assertEquals(handoffs, 2);
  assertEquals(world.posts, [messageID]);
});

test("2.407: transient start:<uuid> and native-confirmation churn during a blocked handoff does not trigger a self-retry loop", async () => {
  let handoffs = 0;
  await using app = await composed(v2, (input) => {
    handoffs++;
    const sid = input.sessionID;
    // Simulate V2 #admit -> finally -> #confirmCompletion() bookkeeping.
    app.index.upsertMetadata(
      metadata(sid, "idle", [`start:admit-${handoffs}`]),
    );
    app.index.upsertMetadata(metadata(sid, "idle", ["native-confirmation"]));
    app.index.upsertMetadata({
      ...metadata(sid, "idle", ["result:bg-1"]),
      activity: {
        completion: { pending: ["result:bg-1"], confirmed: 100 },
      },
    });
    return Promise.resolve({
      state: "blocked",
      messageID: input.messageID!,
      blocker: "selection-needs-idle",
    } as unknown as PromptReceipt);
  });
  const sessionID = "tstv1-2407spin", messageID = "msg_2407spin2407spin2407";
  app.index.upsertMetadata(metadata(sessionID, "idle"));
  await app.rpc.prepare("session.outbox.enqueue", {
    sessionID,
    messageID,
    mode: "normal",
    variant: "low",
    selectionEdits: ["variant"],
    parts: [{ kind: "text", text: "must not spin" }],
  }).run();
  app.start();
  const held = await until(
    () => app.store.get(sessionID, messageID)?.state,
    (state) => state?.phase === "waiting",
  );
  assertEquals(held, { phase: "waiting", reason: "selection-change" });
  // Wait briefly (well under the 1000ms bounded recheck): must NOT spin immediately.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assertEquals(handoffs, 1);
});

test("2.407: an already-idle transient SelectionBlocked recovers via bounded recheck and stops after max attempts across async handed cycles", async () => {
  const db = new OtkDb(await fixture(), [
    sessionOwnersMigrations,
    promptLedgerMigrations,
  ], { busyms: 5000 });
  let handoffs = 0;
  let transient = true;
  const posts: string[] = [];
  const native = stub({
    prompt: {
      delivery: v2,
      prompt: async (input) => {
        handoffs++;
        // Yield a macrotask so #advance/#forgetBlockers runs while state is "handed".
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (transient) {
          return {
            state: "blocked",
            messageID: input.messageID!,
            blocker: "selection-needs-idle",
          } as unknown as PromptReceipt;
        }
        posts.push(input.messageID!);
        return {
          messageID: input.messageID!,
          state: "queued",
        };
      },
      abort: () => Promise.resolve(),
    },
  });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, native);
  instances.default.connectionState = "connected";
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const rpc = new RpcRegistry(native, db);
  const index = new IndexStore();
  index.bindProjectOwners(ownership, "host");
  const ledger = new PromptLedger(rpc, index, console.error, undefined, [
    10,
    15,
    20,
  ]);
  rpc.bindSessions(instances, ownership);
  const lane = {
    listenSessionEffectSettled: () => () => {},
    sessionEffectPending: () => false,
    sessionEffect: (
      _p: string,
      _id: string,
      _s: AbortSignal,
      run: (wait: <R>(ready: Promise<R>) => Promise<R>) => Promise<unknown>,
    ) => run((ready) => ready),
  } as unknown as RequestCoordinator;
  const store = new PromptLedgerStore<LedgerState>(db);
  try {
    // 1. Stays blocked across all 3 async bounded retries -> stops at 1 initial + 3 retries = 4.
    const stuckSession = "tstv1-2407bound";
    const stuckMsg = "msg_2407bound2407bound24";
    index.upsertMetadata(metadata(stuckSession, "idle"));
    await rpc.prepare("session.outbox.enqueue", {
      sessionID: stuckSession,
      messageID: stuckMsg,
      mode: "normal",
      variant: "low",
      selectionEdits: ["variant"],
      parts: [{ kind: "text", text: "bounded stop" }],
    }).run();
    ledger.start(lane, "local");
    await until(() => handoffs, (n) => n >= 4);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assertEquals(handoffs, 4);
    assertEquals(store.get(stuckSession, stuckMsg)?.state, {
      phase: "waiting",
      reason: "selection-change",
    });

    // 2. Transient block clears before first bounded recheck -> delivers automatically.
    const recoverSession = "tstv1-2407recov";
    const recoverMsg = "msg_2407recov2407recov24";
    handoffs = 0;
    transient = true;
    index.upsertMetadata(metadata(recoverSession, "idle"));
    await rpc.prepare("session.outbox.enqueue", {
      sessionID: recoverSession,
      messageID: recoverMsg,
      mode: "normal",
      variant: "low",
      selectionEdits: ["variant"],
      parts: [{ kind: "text", text: "recovers on recheck" }],
    }).run();
    await until(
      () => store.get(recoverSession, recoverMsg)?.state.phase,
      (phase) => phase === "waiting",
    );
    transient = false;
    const accepted = await until(
      () => store.get(recoverSession, recoverMsg)?.state,
      (state) => state?.phase === "accepted",
    );
    assertEquals(accepted?.phase, "accepted");
    assertEquals(handoffs, 2);
    assertEquals(posts, [recoverMsg]);
  } finally {
    ledger.close();
    await db.close();
  }
});

test("2.407: clearing a blocker cancels its pending recheck timer so a replacement blocker schedules its own timer", async () => {
  const db = new OtkDb(await fixture(), [
    sessionOwnersMigrations,
    promptLedgerMigrations,
  ], { busyms: 5000 });
  let handoffs = 0;
  const posts: string[] = [];
  const native = stub({
    prompt: {
      delivery: v2,
      prompt: (input) => {
        handoffs++;
        if (handoffs <= 2) {
          return Promise.resolve({
            state: "blocked",
            messageID: input.messageID!,
            blocker: "selection-needs-idle",
          } as unknown as PromptReceipt);
        }
        posts.push(input.messageID!);
        return Promise.resolve({
          messageID: input.messageID!,
          state: "queued",
        });
      },
      abort: () => Promise.resolve(),
    },
  });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, native);
  instances.default.connectionState = "connected";
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const rpc = new RpcRegistry(native, db);
  const index = new IndexStore();
  index.bindProjectOwners(ownership, "host");
  // Delay 40ms: long enough for external agent change to replace blocker #1 before timer #1 fires.
  const ledger = new PromptLedger(rpc, index, console.error, undefined, [
    40,
    60,
  ]);
  rpc.bindSessions(instances, ownership);
  const lane = {
    listenSessionEffectSettled: () => () => {},
    sessionEffectPending: () => false,
    sessionEffect: (
      _p: string,
      _id: string,
      _s: AbortSignal,
      run: (wait: <R>(ready: Promise<R>) => Promise<R>) => Promise<unknown>,
    ) => run((ready) => ready),
  } as unknown as RequestCoordinator;
  const store = new PromptLedgerStore<LedgerState>(db);
  try {
    const sid = "tstv1-2407repl";
    const mid = "msg_2407repl2407repl2407";
    index.upsertMetadata({ ...metadata(sid, "idle"), agent: "build" });
    await rpc.prepare("session.outbox.enqueue", {
      sessionID: sid,
      messageID: mid,
      mode: "normal",
      variant: "low",
      selectionEdits: ["variant"],
      parts: [{ kind: "text", text: "replacement blocker timer" }],
    }).run();
    ledger.start(lane, "local");
    // Wait for first blocked handoff (schedules timer #1 for blocker #1).
    await until(() => handoffs, (n) => n >= 1);
    await until(
      () => store.get(sid, mid)?.state.phase,
      (phase) => phase === "waiting",
    );
    // External agent change clears blocker #1 before timer #1 fires -> triggers handoff #2 (blocker #2).
    index.upsertMetadata({ ...metadata(sid, "idle"), agent: "plan" });
    await until(() => handoffs, (n) => n >= 2);
    // Blocker #2 MUST have its own active recheck timer and deliver on handoff #3.
    const accepted = await until(
      () => store.get(sid, mid)?.state,
      (state) => state?.phase === "accepted",
    );
    assertEquals(accepted?.phase, "accepted");
    assertEquals(handoffs, 3);
    assertEquals(posts, [mid]);
  } finally {
    ledger.close();
    await db.close();
  }
});

test("2.407: external activity reset cancels pending recheck timer and grants 3 fresh timed rechecks", async () => {
  const db = new OtkDb(await fixture(), [
    sessionOwnersMigrations,
    promptLedgerMigrations,
  ], { busyms: 5000 });
  let handoffs = 0;
  const native = stub({
    prompt: {
      delivery: v2,
      prompt: async (input) => {
        handoffs++;
        await new Promise((resolve) => setTimeout(resolve, 2));
        return {
          state: "blocked",
          messageID: input.messageID!,
          blocker: "selection-needs-idle",
        } as unknown as PromptReceipt;
      },
      abort: () => Promise.resolve(),
    },
  });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, native);
  instances.default.connectionState = "connected";
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const rpc = new RpcRegistry(native, db);
  const index = new IndexStore();
  index.bindProjectOwners(ownership, "host");
  // Delay[0]=15ms, Delay[1]=60ms (armed when external activity arrives), Delay[2]=20ms.
  const ledger = new PromptLedger(rpc, index, console.error, undefined, [
    15,
    60,
    20,
  ]);
  rpc.bindSessions(instances, ownership);
  const lane = {
    listenSessionEffectSettled: () => () => {},
    sessionEffectPending: () => false,
    sessionEffect: (
      _p: string,
      _id: string,
      _s: AbortSignal,
      run: (wait: <R>(ready: Promise<R>) => Promise<R>) => Promise<unknown>,
    ) => run((ready) => ready),
  } as unknown as RequestCoordinator;
  const store = new PromptLedgerStore<LedgerState>(db);
  try {
    const sid = "tstv1-2407rst";
    const mid = "msg_2407rst2407rst2407rs";
    index.upsertMetadata({ ...metadata(sid, "idle"), agent: "build" });
    await rpc.prepare("session.outbox.enqueue", {
      sessionID: sid,
      messageID: mid,
      mode: "normal",
      variant: "low",
      selectionEdits: ["variant"],
      parts: [{ kind: "text", text: "reset recheck budget" }],
    }).run();
    ledger.start(lane, "local");
    // Handoff #1 (initial) + Handoff #2 (after 15ms timer #1) -> timer #2 (60ms) is now armed.
    await until(() => handoffs, (n) => n >= 2);
    await until(
      () => store.get(sid, mid)?.state.phase,
      (phase) => phase === "waiting",
    );
    // External activity resets attempts and cancels pending 60ms timer #2 -> triggers handoff #3.
    index.upsertMetadata({ ...metadata(sid, "idle"), agent: "plan" });
    await until(() => handoffs, (n) => n >= 3);
    // After handoff #3, must run 3 fresh timed rechecks (handoffs #4, #5, #6), then stop.
    await until(() => handoffs, (n) => n >= 6);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assertEquals(handoffs, 6);
    assertEquals(store.get(sid, mid)?.state, {
      phase: "waiting",
      reason: "selection-change",
    });
  } finally {
    ledger.close();
    await db.close();
  }
});

test("2.461: accepted reconciliation and stop helpers preserve exact state boundaries", () => {
  const acceptedInbox: LedgerState = {
    phase: "accepted",
    evidence: "native-inbox",
  };
  const acceptedHistory: LedgerState = {
    phase: "accepted",
    evidence: "native-history",
  };
  const unknown: LedgerState = { phase: "unknown", evidence: "no-receipt" };
  const admitted: LedgerState = { phase: "admitted" };
  const waiting: LedgerState = { phase: "waiting", reason: "current-reply" };
  const handed: LedgerState = { phase: "handed", evidence: "in-flight" };
  const started: LedgerState = {
    phase: "started",
    evidence: "native-promotion",
  };
  const withdrawnCancel: LedgerState = {
    phase: "withdrawn",
    by: "native-cancel",
  };
  const withdrawnRecall: LedgerState = { phase: "withdrawn", by: "recall" };
  const settledAbsent: LedgerState = {
    phase: "settled",
    result: "failed",
    reason: nativePromptAbsent,
  };
  const settledStopped: LedgerState = {
    phase: "settled",
    result: "failed",
    reason: stoppedBeforeStart,
  };
  const automation = {
    expires: "if-not-deliverable" as const,
    source: "builtin" as const,
    pluginId: "example",
    controlId: "babysit",
    occurrenceKey: "occ-1",
    settledTerminal: 1,
    policyRevision: 0,
    controlRevision: 1,
  };

  assertEquals(ledgerNativeCancellable(acceptedInbox, v2), true);
  assertEquals(ledgerNativeCancellable(acceptedInbox, v1), false);
  assertEquals(ledgerNativeCancellable(acceptedHistory, v2), false);
  assertEquals(ledgerNativeCancellable(unknown, v2), false);
  assertEquals(ledgerNativeCancellable(admitted, v2), false);

  assertEquals(ledgerCheckable(unknown, { checkable: true }), true);
  assertEquals(ledgerCheckable(acceptedInbox, { checkable: true }), true);
  assertEquals(ledgerCheckable(acceptedInbox, { checkable: false }), false);
  assertEquals(ledgerCheckable(acceptedHistory, { checkable: true }), false);
  assertEquals(ledgerCheckable(admitted, { checkable: true }), false);
  assertEquals(ledgerCheckable(started, { checkable: true }), false);

  assertEquals(
    nativeWithdrawalFact(acceptedInbox, { state: "withdrawn" }),
    { type: "withdrawn", by: "native-cancel" },
  );
  assertEquals(
    nativeWithdrawalFact(acceptedInbox, { state: "absent" }),
    { type: "withdrawn", by: "native-cancel" },
  );
  assertEquals(
    nativeWithdrawalFact(unknown, { state: "absent" }, {
      type: "stopped",
      reason: stoppedBeforeStart,
    }),
    { type: "stopped", reason: stoppedBeforeStart },
  );
  assertEquals(
    nativeWithdrawalFact(acceptedInbox, { state: "started" }),
    { type: "started", evidence: "native-promotion" },
  );
  assertEquals(
    nativeWithdrawalFact(acceptedInbox, { state: "unconfirmed" }),
    undefined,
  );
  for (const local of [admitted, waiting, handed]) {
    assertEquals(nativeWithdrawalFact(local, { state: "absent" }), undefined);
    assertEquals(
      nativeWithdrawalFact(local, { state: "withdrawn" }),
      undefined,
    );
  }

  assertEquals(
    observedAbsenceFact({ state: acceptedInbox, automation: undefined }),
    { type: "absent", reason: nativePromptAbsent },
  );
  assertEquals(
    observedAbsenceFact({ state: acceptedInbox, automation }),
    { type: "withdrawn", by: "native-cancel" },
  );
  assertEquals(
    observedAbsenceFact({ state: unknown, automation: undefined }),
    { type: "absent", reason: nativePromptAbsent },
  );
  assertEquals(
    observedAbsenceFact({ state: unknown, automation }),
    { type: "absent", reason: nativePromptAbsent },
  );
  assertEquals(
    observedAbsenceFact({ state: admitted, automation: undefined }),
    undefined,
  );

  assertEquals(checkSubmissionEligibility(undefined), "check");
  assertEquals(checkSubmissionEligibility(unknown), "check");
  assertEquals(checkSubmissionEligibility(acceptedInbox), "check");
  assertEquals(checkSubmissionEligibility(settledAbsent), "absent");
  assertEquals(checkSubmissionEligibility(withdrawnCancel), "absent");
  assertEquals(checkSubmissionEligibility(acceptedHistory), "unavailable");
  assertEquals(checkSubmissionEligibility(admitted), "unavailable");
  assertEquals(checkSubmissionEligibility(started), "unavailable");
  assertEquals(checkSubmissionEligibility(withdrawnRecall), "unavailable");
  assertEquals(checkSubmissionEligibility(settledStopped), "unavailable");

  assertEquals(shouldConcludeObservedAbsence(acceptedInbox), true);
  assertEquals(shouldConcludeObservedAbsence(acceptedHistory), false);
  assertEquals(shouldConcludeObservedAbsence(unknown), false);
  assertEquals(shouldConcludeObservedAbsence(admitted), false);

  assertEquals(
    stopCancelledFact({ automation: undefined }),
    { type: "stopped", reason: stoppedBeforeStart },
  );
  assertEquals(
    stopCancelledFact({ automation }),
    { type: "withdrawn", by: "native-cancel" },
  );
});

test("2.461: session.withdraw reconciles accepted rows and never withdraws local rows on absent", async () => {
  const receipts = new Map<string, WithdrawReceipt>();
  await using app = await composed(v2, () => {
    throw Error("unused");
  }, {
    prompt: {
      delivery: v2,
      prompt: () => Promise.reject(Error("unused")),
      abort: () => Promise.resolve(),
      withdraw: (_sid, mid) =>
        Promise.resolve(receipts.get(mid) ?? { state: "absent" }),
    },
  });
  const sessionID = "tstv1-withdraw-reconcile";
  registerPrompt(app.rpc, undefined, app.ledger);

  const cases: [string, LedgerState, WithdrawReceipt, LedgerState][] = [
    [
      "msg_2461w100000000000000",
      { phase: "accepted", evidence: "native-inbox" },
      { state: "withdrawn" },
      { phase: "withdrawn", by: "native-cancel" },
    ],
    [
      "msg_2461w200000000000000",
      { phase: "accepted", evidence: "native-inbox" },
      { state: "absent" },
      { phase: "withdrawn", by: "native-cancel" },
    ],
    [
      "msg_2461w300000000000000",
      { phase: "accepted", evidence: "native-inbox" },
      { state: "started" },
      { phase: "started", evidence: "native-promotion" },
    ],
    [
      "msg_2461w400000000000000",
      { phase: "accepted", evidence: "native-inbox" },
      { state: "unconfirmed" },
      { phase: "accepted", evidence: "native-inbox" },
    ],
    [
      "msg_2461w500000000000000",
      { phase: "admitted" },
      { state: "absent" },
      { phase: "admitted" },
    ],
    [
      "msg_2461w600000000000000",
      { phase: "waiting", reason: "current-reply" },
      { state: "absent" },
      { phase: "waiting", reason: "current-reply" },
    ],
  ];

  for (const [messageID, initial, receipt, expected] of cases) {
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: messageID }],
    }).run();
    if (initial.phase !== "admitted") {
      app.store.apply(app.store.get(sessionID, messageID)!, initial, {
        release: false,
      });
    }
    receipts.set(messageID, receipt);
    assertEquals(
      await app.rpc.dispatch("session.withdraw", { sessionID, messageID }),
      receipt,
    );
    assertEquals(app.store.get(sessionID, messageID)?.state, expected);
  }
});

test("2.461: explicit session.outbox.check reconciles accepted human rows and caches absence", async () => {
  const reads: string[][] = [];
  let evidence: PromptEvidence = { state: "unavailable" };
  await using app = await composed(v2, () => {
    throw Error("unused");
  }, {
    prompt: {
      delivery: v2,
      prompt: () => Promise.reject(Error("unused")),
      abort: () => Promise.resolve(),
      checkSubmission: (sid, mid) => {
        reads.push([sid, mid]);
        return Promise.resolve(evidence);
      },
    },
  });
  const sessionID = "tstv1-check-accepted";
  const absentID = "msg_2461c100000000000000";
  const startedID = "msg_2461c200000000000000";
  const parts = [{ kind: "text" as const, text: "keep human draft" }];

  for (const messageID of [absentID, startedID]) {
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts,
    }).run();
    app.store.apply(app.store.get(sessionID, messageID)!, {
      phase: "accepted",
      evidence: "native-inbox",
    }, { release: false });
  }

  const before = app.ledger.frame(sessionID).items;
  assertEquals(before[0].checkable, true);
  assertEquals(before[1].checkable, true);

  assertEquals(
    await app.rpc.prepare("session.outbox.check", {
      sessionID,
      messageID: absentID,
    }).run(),
    { state: "unavailable" },
  );
  assertEquals(app.store.get(sessionID, absentID)?.state, {
    phase: "accepted",
    evidence: "native-inbox",
  });

  evidence = { state: "unsupported" };
  assertEquals(
    await app.rpc.prepare("session.outbox.check", {
      sessionID,
      messageID: absentID,
    }).run(),
    { state: "unsupported" },
  );
  assertEquals(app.store.get(sessionID, absentID)?.state, {
    phase: "accepted",
    evidence: "native-inbox",
  });

  evidence = { state: "absent" };
  assertEquals(
    await app.rpc.prepare("session.outbox.check", {
      sessionID,
      messageID: absentID,
    }).run(),
    { state: "absent" },
  );
  const item = app.ledger.frame(sessionID).items.find((entry) =>
    entry.messageID === absentID
  )!;
  assertEquals(item.state, {
    phase: "settled",
    result: "failed",
    reason: nativePromptAbsent,
  });
  assertEquals(item.recallable, true);
  assertEquals(item.parts, parts);

  const countBeforeRepeat = reads.length;
  assertEquals(
    await app.rpc.prepare("session.outbox.check", {
      sessionID,
      messageID: absentID,
    }).run(),
    { state: "absent" },
  );
  assertEquals(reads.length, countBeforeRepeat);

  evidence = {
    state: "present",
    receipt: { messageID: startedID, state: "started" },
  };
  assertEquals(
    await app.rpc.prepare("session.outbox.check", {
      sessionID,
      messageID: startedID,
    }).run(),
    evidence,
  );
  assertEquals(app.store.get(sessionID, startedID)?.state, {
    phase: "started",
    evidence: "native-promotion",
  });
});

test("2.461: passive exact observation retires absent accepted rows, spares unknown, and prefers promotion", async () => {
  const sessionID = "tstv1-passive-observe";
  const acceptedID = "msg_2461p100000000000000";
  const unknownID = "msg_2461p200000000000000";
  const promotedID = "msg_2461p300000000000000";
  const evidenceByID = new Map<string, () => Promise<PromptEvidence>>();
  const promotedGate = Promise.withResolvers<PromptEvidence>();
  const promotedStarted = Promise.withResolvers<void>();
  let promotedReported = false;

  await using app = await composed(v2, () => {
    throw Error("unused");
  }, {
    prompt: {
      delivery: v2,
      prompt: () => Promise.reject(Error("unused")),
      abort: () => Promise.resolve(),
      checkSubmission: (_sid, mid) =>
        evidenceByID.get(mid)?.() ?? Promise.resolve({ state: "unavailable" }),
    },
  });
  bindReportedReads(app.native.core, () =>
    ({
      deliveryFor: (
        { correlation }: { session: string; correlation: string },
      ) =>
        promotedReported && correlation === promotedID
          ? { message: promotedID, state: "started" }
          : undefined,
    }) as unknown as ReportedReads);
  app.index.upsertMetadata(metadata(sessionID, "idle"));

  for (
    const [messageID, state] of [
      [acceptedID, { phase: "accepted", evidence: "native-inbox" }],
      [unknownID, { phase: "unknown", evidence: "no-receipt" }],
      [promotedID, { phase: "accepted", evidence: "native-inbox" }],
    ] as const
  ) {
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: messageID }],
    }).run();
    app.store.apply(app.store.get(sessionID, messageID)!, state, {
      release: false,
    });
  }

  let observedUnknown = 0;
  evidenceByID.set(acceptedID, () =>
    Promise.resolve({
      state: "present",
      receipt: { messageID: acceptedID, state: "queued" },
    }));
  evidenceByID.set(unknownID, () => {
    observedUnknown++;
    return Promise.resolve({ state: "absent" });
  });
  evidenceByID.set(promotedID, () => {
    promotedStarted.resolve();
    return promotedGate.promise;
  });

  app.start();
  await promotedStarted.promise;
  await until(() => observedUnknown, (count) => count >= 1);

  // Promotion reported while exact read is in flight beats a stale absent read.
  promotedReported = true;
  promotedGate.resolve({ state: "absent" });
  assertEquals(
    await until(
      () => app.store.get(sessionID, promotedID)?.state,
      (state) => state?.phase === "started",
    ),
    { phase: "started", evidence: "native-promotion" },
  );

  // Unknown stays unconcluded on passive absent.
  assertEquals(app.store.get(sessionID, unknownID)?.state, {
    phase: "unknown",
    evidence: "no-receipt",
  });

  // External native removal triggers passive observation and reconciles accepted -> absent.
  evidenceByID.set(acceptedID, () => Promise.resolve({ state: "absent" }));
  app.ledger.content(sessionID, {
    op: "message.remove",
    messageID: acceptedID,
  });
  assertEquals(
    await until(
      () => app.store.get(sessionID, acceptedID)?.state,
      (state) => state?.phase === "settled",
    ),
    {
      phase: "settled",
      result: "failed",
      reason: nativePromptAbsent,
    },
  );
  assert(app.store.get(sessionID, acceptedID)?.payloadRef);
});

test("2.461: Stop cancels mixed human and automation accepted rows while keeping only human drafts in stopped", async () => {
  const withdrawn: string[] = [];
  await using app = await composed(v2, () => {
    throw Error("unused");
  }, {
    prompt: {
      delivery: v2,
      prompt: () => Promise.reject(Error("unused")),
      abort: () => Promise.resolve(),
      withdraw: (_sid, mid) => {
        withdrawn.push(mid);
        return Promise.resolve({ state: "withdrawn" });
      },
    },
  });
  const sessionID = "tstv1-stop-mixed";
  const humanAccepted = "msg_2461s100000000000000";
  const humanLocal = "msg_2461s200000000000000";
  const autoAccepted = "msg_2461s300000000000000";
  app.index.upsertMetadata(metadata(sessionID, "idle"));

  for (const messageID of [humanAccepted, humanLocal]) {
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: messageID }],
    }).run();
  }
  app.store.apply(app.store.get(sessionID, humanAccepted)!, {
    phase: "accepted",
    evidence: "native-inbox",
  }, { release: false });

  app.store.admit({
    sessionID,
    messageID: autoAccepted,
    intent: "queue",
    kind: "prompt",
    createdAt: Date.now(),
    payload: JSON.stringify({
      sessionID,
      messageID: autoAccepted,
      mode: "normal",
      delivery: "queue",
      parts: [{ kind: "text", text: "auto follow-up" }],
    }),
    fingerprint: "fp-auto-accepted",
    origin: {
      kind: "plugin",
      source: "builtin",
      pluginId: "example",
      label: "Babysitter",
    },
    automation: {
      expires: "if-not-deliverable",
      source: "builtin",
      pluginId: "example",
      controlId: "babysit",
      occurrenceKey: "occ-stop-mixed",
      settledTerminal: 1,
      policyRevision: 0,
      controlRevision: 1,
    },
  });
  app.store.apply(app.store.get(sessionID, autoAccepted)!, {
    phase: "accepted",
    evidence: "native-inbox",
  }, { release: false });

  await app.ledger.stopPending(sessionID);
  await app.ledger.sweepPendingAfterAbort(sessionID);

  assertEquals(withdrawn.sort(), [autoAccepted, humanAccepted].sort());
  assertEquals(app.store.get(sessionID, humanAccepted)?.state, {
    phase: "settled",
    result: "failed",
    reason: stoppedBeforeStart,
  });
  assertEquals(app.store.get(sessionID, humanLocal)?.state, {
    phase: "settled",
    result: "failed",
    reason: stoppedBeforeStart,
  });
  assertEquals(app.store.get(sessionID, autoAccepted)?.state, {
    phase: "withdrawn",
    by: "native-cancel",
  });
  assertEquals(app.store.get(sessionID, autoAccepted)?.payloadRef, null);
  assertEquals(
    await app.rpc.prepare("session.outbox.stopped", { sessionID }).run(),
    [humanAccepted, humanLocal],
  );
});

test("2.461: reconcileCheckedEvidence gives reported promotion precedence over stale absent reads", () => {
  const messageID = "msg_2461r100000000000000";
  const started: PromptEvidence = {
    state: "present",
    receipt: { messageID, state: "started" },
  };
  const queued: PromptEvidence = {
    state: "present",
    receipt: { messageID, state: "queued" },
  };
  assertEquals(
    reconcileCheckedEvidence({ state: "absent" }, messageID, true),
    started,
  );
  assertEquals(
    reconcileCheckedEvidence({ state: "absent" }, messageID, false),
    { state: "absent" },
  );
  for (const promoted of [false, true]) {
    assertEquals(
      reconcileCheckedEvidence(queued, messageID, promoted),
      queued,
    );
    assertEquals(
      reconcileCheckedEvidence(started, messageID, promoted),
      started,
    );
    assertEquals(
      reconcileCheckedEvidence({ state: "unavailable" }, messageID, promoted),
      { state: "unavailable" },
    );
    assertEquals(
      reconcileCheckedEvidence({ state: "unsupported" }, messageID, promoted),
      { state: "unsupported" },
    );
  }
});

test("2.461: explicit session.outbox.check honors reported promotion before and during exact reads", async () => {
  const sessionID = "tstv1-check-promotion";
  const preReportedID = "msg_2461cp10000000000000";
  const midFlightID = "msg_2461cp20000000000000";
  const midFlightUnknownID = "msg_2461cp30000000000000";
  const reported = new Set<string>([preReportedID]);
  const reads: string[] = [];
  const gates = new Map<string, PromiseWithResolvers<PromptEvidence>>();
  const startedReads = new Map<string, PromiseWithResolvers<void>>();
  for (const id of [midFlightID, midFlightUnknownID]) {
    gates.set(id, Promise.withResolvers<PromptEvidence>());
    startedReads.set(id, Promise.withResolvers<void>());
  }

  await using app = await composed(v2, () => {
    throw Error("unused");
  }, {
    prompt: {
      delivery: v2,
      prompt: () => Promise.reject(Error("unused")),
      abort: () => Promise.resolve(),
      checkSubmission: (_sid, mid) => {
        reads.push(mid);
        startedReads.get(mid)?.resolve();
        return gates.get(mid)?.promise ?? Promise.resolve({ state: "absent" });
      },
    },
  });
  bindReportedReads(app.native.core, () =>
    ({
      deliveryFor: (
        { correlation }: { session: string; correlation: string },
      ) =>
        reported.has(correlation)
          ? { message: correlation, state: "started" }
          : undefined,
    }) as unknown as ReportedReads);

  for (
    const [messageID, state] of [
      [preReportedID, { phase: "accepted", evidence: "native-inbox" }],
      [midFlightID, { phase: "accepted", evidence: "native-inbox" }],
      [midFlightUnknownID, { phase: "unknown", evidence: "no-receipt" }],
    ] as const
  ) {
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: messageID }],
    }).run();
    app.store.apply(app.store.get(sessionID, messageID)!, state, {
      release: false,
    });
  }

  // Reported promotion already present before #exactEvidence beats absence without native read.
  assertEquals(
    await app.rpc.prepare("session.outbox.check", {
      sessionID,
      messageID: preReportedID,
    }).run(),
    {
      state: "present",
      receipt: { messageID: preReportedID, state: "started" },
    },
  );
  assertEquals(reads, []);
  assertEquals(app.store.get(sessionID, preReportedID)?.state, {
    phase: "started",
    evidence: "native-promotion",
  });

  // Promotion reported while #exactEvidence is in flight beats stale absent for accepted and unknown rows.
  for (const messageID of [midFlightID, midFlightUnknownID]) {
    const checking = app.rpc.prepare("session.outbox.check", {
      sessionID,
      messageID,
    }).run();
    await startedReads.get(messageID)!.promise;
    reported.add(messageID);
    gates.get(messageID)!.resolve({ state: "absent" });
    assertEquals(await checking, {
      state: "present",
      receipt: { messageID, state: "started" },
    });
    assertEquals(app.store.get(sessionID, messageID)?.state, {
      phase: "started",
      evidence: "native-promotion",
    });
  }
  assertEquals(reads, [midFlightID, midFlightUnknownID]);
});

test("2.437: single-decision ledger skips hydrate for indexed native-queue sends and gates interactive hydrate for cold, stale idle-only, stale blockers, waiting-for-user, legacy recovery, disconnect, stop, and close", async () => {
  const waitUntil = async (fn: () => boolean, limitMs = 2000) => {
    const end = Date.now() + limitMs;
    while (!fn()) {
      if (Date.now() > end) throw new Error("Timed out waiting for condition");
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  // 1. Native-queue session with existing stale metadata hands off immediately with ZERO core.hydrate calls.
  {
    const sessionID = "tstv1-native-queue-fast";
    const messageID = "msg_2437nq10000000000000";
    const hydrated: { ids: readonly string[]; priority?: string }[] = [];
    const handed: string[] = [];
    await using app = await composed(v2, (input) => {
      handed.push(input.messageID!);
      return Promise.resolve({
        messageID: input.messageID!,
        state: "accepted",
        evidence: "native-inbox",
      });
    });
    app.native.core.hydrate = (ids, _signal, options) => {
      hydrated.push({ ids: [...ids], priority: options?.priority });
      return new Promise(() => {}); // wedged if called!
    };
    app.index.upsertMetadata({
      ...metadata(sessionID, "busy"),
      activityAuthority: "stale",
    });
    app.start();
    app.ledger.wake("host", "gen-1");
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "fast handoff" }],
    }).run();
    await waitUntil(() => handed.includes(messageID));
    assertEquals(hydrated, []);
  }

  // 2. Cold unindexed native-queue session hydrates ONCE with { priority: "interactive" }.
  {
    const sessionID = "tstv1-cold-interactive";
    const messageID = "msg_2437ci10000000000000";
    const hydrated: { ids: readonly string[]; priority?: string }[] = [];
    const handed: string[] = [];
    await using app = await composed(v2, (input) => {
      handed.push(input.messageID!);
      return Promise.resolve({
        messageID: input.messageID!,
        state: "accepted",
        evidence: "native-inbox",
      });
    });
    app.native.core.hydrate = (ids, _signal, options) => {
      hydrated.push({ ids: [...ids], priority: options?.priority });
      app.index.upsertMetadata(metadata(sessionID, "idle"));
      return Promise.resolve();
    };
    app.start();
    app.ledger.wake("host", "gen-1");
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "cold hydrate" }],
    }).run();
    await waitUntil(() => handed.includes(messageID));
    assertEquals(hydrated, [{ ids: [sessionID], priority: "interactive" }]);
  }

  // 3. Idle-only session with stale activity hydrates once with { priority: "interactive" } and hands off.
  {
    const sessionID = "tstv1-idle-stale";
    const messageID = "msg_2437is10000000000000";
    const hydrated: { ids: readonly string[]; priority?: string }[] = [];
    const handed: string[] = [];
    await using app = await composed(v1, (input) => {
      handed.push(input.messageID!);
      return Promise.resolve({
        messageID: input.messageID!,
        state: "started",
        evidence: "native-accept",
      });
    });
    app.native.core.hydrate = (ids, _signal, options) => {
      hydrated.push({ ids: [...ids], priority: options?.priority });
      app.index.upsertMetadata(metadata(sessionID, "idle"));
      return Promise.resolve();
    };
    app.index.upsertMetadata({
      ...metadata(sessionID, "idle"),
      activityAuthority: "stale",
    });
    app.start();
    app.ledger.wake("host", "gen-1");
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "stale idle" }],
    }).run();
    await waitUntil(() => handed.includes(messageID));
    assertEquals(hydrated, [{ ids: [sessionID], priority: "interactive" }]);
  }

  // 4. Stale waiting-for-user hold hydrates once with { priority: "interactive" } to clear.
  {
    const sessionID = "tstv1-stale-wait-user";
    const messageID = "msg_2437wu10000000000000";
    const hydrated: { ids: readonly string[]; priority?: string }[] = [];
    const handed: string[] = [];
    await using app = await composed(v2, (input) => {
      handed.push(input.messageID!);
      return Promise.resolve({
        messageID: input.messageID!,
        state: "accepted",
        evidence: "native-inbox",
      });
    });
    app.native.core.hydrate = (ids, _signal, options) => {
      hydrated.push({ ids: [...ids], priority: options?.priority });
      app.index.upsertMetadata(metadata(sessionID, "idle"));
      return Promise.resolve();
    };
    app.index.upsertMetadata({
      ...metadata(sessionID, "idle"),
      activityAuthority: "stale",
      attention: {
        permissions: 1,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    app.start();
    app.ledger.wake("host", "gen-1");
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "clear stale ask" }],
    }).run();
    await waitUntil(() => handed.includes(messageID));
    assertEquals(hydrated, [{ ids: [sessionID], priority: "interactive" }]);
  }

  // 5. Remembered selection-change blocker with stale activity hydrates once to clear.
  {
    const sessionID = "tstv1-stale-sel-block";
    const messageID = "msg_2437sb10000000000000";
    const hydrated: { ids: readonly string[]; priority?: string }[] = [];
    const handed: string[] = [];
    await using app = await composed(v2, (input) => {
      handed.push(input.messageID!);
      return Promise.resolve({
        messageID: input.messageID!,
        state: "accepted",
        evidence: "native-inbox",
      });
    });
    app.native.core.hydrate = (ids, _signal, options) => {
      hydrated.push({ ids: [...ids], priority: options?.priority });
      app.index.upsertMetadata(metadata(sessionID, "idle"));
      return Promise.resolve();
    };
    app.index.upsertMetadata({
      ...metadata(sessionID, "busy"),
      activityAuthority: "stale",
    });
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "restored selection wait" }],
    }).run();
    app.store.apply(
      app.store.get(sessionID, messageID)!,
      { phase: "waiting", reason: "selection-change" },
      { release: false },
    );
    app.start();
    app.ledger.wake("host", "gen-1");
    await waitUntil(() => handed.includes(messageID));
    assertEquals(hydrated, [{ ids: [sessionID], priority: "interactive" }]);
  }

  // 6. Legacy backend (!checkSubmission) with recovered phase === "unknown" and stale metadata
  // hydrates BEFORE legacy history scan so wasIdle is true and settles to failed / not-in-history.
  {
    const sessionID = "tstv1-legacy-unknown";
    const messageID = "msg_2437lu10000000000000";
    const events: string[] = [];
    await using app = await composed(v1, () => Promise.reject(Error("unused")));
    app.native.core.hydrate = (ids, _signal, options) => {
      events.push(`hydrate:${options?.priority}:${ids.join(",")}`);
      app.index.upsertMetadata(metadata(sessionID, "idle"));
      return Promise.resolve();
    };
    const origListMessages = app.native.core.listMessages.bind(app.native.core);
    app.native.core.listMessages = (id, opts, signal) => {
      events.push("listMessages");
      return origListMessages(id, opts, signal);
    };
    app.index.upsertMetadata({
      ...metadata(sessionID, "idle"),
      activityAuthority: "stale",
    });
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "legacy recover" }],
    }).run();
    app.store.apply(
      app.store.get(sessionID, messageID)!,
      { phase: "unknown", evidence: "no-receipt" },
      { release: false },
    );
    app.start();
    app.ledger.wake("host", "gen-1");
    await waitUntil(() => {
      const state = app.store.get(sessionID, messageID)?.state;
      return state?.phase === "unknown" && state.evidence === "not-in-history";
    });
    assertEquals(events[0], `hydrate:interactive:${sessionID}`);
    assertEquals(events[1], "listMessages");
    assertEquals(app.store.get(sessionID, messageID)?.state, {
      phase: "unknown",
      evidence: "not-in-history",
    });
  }

  // 7. Disconnect during await #hydrateForGeneration re-reads connected === false and skips #observe.
  {
    const sessionID = "tstv1-disconnect-hydrate";
    const messageID = "msg_2437dh10000000000000";
    const hydrateGate = Promise.withResolvers<void>();
    const hydrateStarted = Promise.withResolvers<void>();
    let listCalls = 0;
    await using app = await composed(v1, () => Promise.reject(Error("unused")));
    app.native.core.hydrate = async () => {
      hydrateStarted.resolve();
      await hydrateGate.promise;
    };
    const origListMessages = app.native.core.listMessages.bind(app.native.core);
    app.native.core.listMessages = (id, opts, signal) => {
      listCalls++;
      return origListMessages(id, opts, signal);
    };
    app.index.upsertMetadata({
      ...metadata(sessionID, "idle"),
      activityAuthority: "stale",
    });
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "disconnect mid hydrate" }],
    }).run();
    app.store.apply(
      app.store.get(sessionID, messageID)!,
      { phase: "unknown", evidence: "no-receipt" },
      { release: false },
    );
    app.start();
    app.ledger.wake("host", "gen-1");
    await hydrateStarted.promise;
    app.instances.default.connectionState = "reconnecting";
    hydrateGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assertEquals(listCalls, 0);
  }

  // 8. beginStop during in-flight #hydrateForGeneration stops cleanly without calling #observe or handing off.
  {
    const sessionID = "tstv1-stop-hydrate";
    const messageID = "msg_2437sh10000000000000";
    const hydrateGate = Promise.withResolvers<void>();
    const hydrateStarted = Promise.withResolvers<void>();
    let handCalls = 0;
    await using app = await composed(v1, () => {
      handCalls++;
      return Promise.resolve({
        messageID,
        state: "started",
        evidence: "native-accept",
      });
    });
    app.native.core.hydrate = async () => {
      hydrateStarted.resolve();
      await hydrateGate.promise;
      app.index.upsertMetadata(metadata(sessionID, "idle"));
    };
    app.index.upsertMetadata({
      ...metadata(sessionID, "idle"),
      activityAuthority: "stale",
    });
    app.start();
    app.ledger.wake("host", "gen-1");
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "stop mid hydrate" }],
    }).run();
    await hydrateStarted.promise;
    app.ledger.beginStop(sessionID);
    hydrateGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assertEquals(handCalls, 0);
    app.ledger.finishStop(sessionID);
  }

  // 9. ledger.close() clears #hydrated cleanly (smoke verification of close path after hydrate).
  {
    const sessionID = "tstv1-close-hydrate";
    const messageID = "msg_2437ch10000000000000";
    let hydrateCount = 0;
    await using app = await composed(v1, () =>
      Promise.resolve({
        messageID,
        state: "started",
        evidence: "native-accept",
      }));
    app.native.core.hydrate = () => {
      hydrateCount++;
      app.index.upsertMetadata(metadata(sessionID, "idle"));
      return Promise.resolve();
    };
    app.index.upsertMetadata({
      ...metadata(sessionID, "idle"),
      activityAuthority: "stale",
    });
    app.start();
    app.ledger.wake("host", "gen-1");
    await app.rpc.prepare("session.outbox.enqueue", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "close clears hydrated" }],
    }).run();
    await waitUntil(() => hydrateCount === 1);
    app.ledger.close();
    assertEquals(hydrateCount, 1);
  }
});
