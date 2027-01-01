// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import type { Harness, HarnessSink } from "@otk/harness";
import {
  canonicalRequest,
  type OperationContext,
  OperationFailure,
  type PendingReplyCustody,
  type PendingReplyPort,
  type PermissionReply,
  type PermissionRequest,
  type PermissionsCapability,
  type ReceiptData,
  type RequestEvent,
} from "@otk/protocol";
import {
  OtkDb,
  permissionMigrations,
  PermissionStore,
  Requests,
  requestsMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  classifyPendingReplyRecovery,
  parseReplyCustody,
  stillPendingReplyFailure,
} from "../../../core/features/reply-custody.ts";
import {
  manualReplyOwner,
  PermissionFeature,
} from "../../../core/features/approvals.ts";
import { register as registerPermissions } from "../../../core/features/permissions.ts";
import { register as registerQuestions } from "../../../core/features/questions.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { ExecutionFailure } from "../../../core/requests/failures.ts";
import {
  claimPendingReply,
  shouldReconcileUnknownEffect,
} from "../../../core/requests/pending-reply-fence.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { standardPermissionOptions } from "../../fixtures/permission-options.ts";
import { permissionEntry } from "../../support/hosted-approvals.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { fixture } from "./support.ts";

function encodeReceiptFields(receipt: ReceiptData) {
  const encoded: { kind: string; value: unknown } = receipt;
  return {
    receipt_kind: encoded.kind,
    receipt_json: canonicalRequest(encoded.value),
  };
}

const identity = {
  requestID: "que_1",
  sessionID: "opcv1-ses_test",
  directory: "/native/ask",
  workspaceID: "workspace",
  tool: { messageID: "msg_exact", callID: "call_exact" },
};

Deno.test("reply custody allowlists only the native route, exact source, and submitted input", () => {
  const witness = {
    method: "question.reply",
    instance: "secondary",
    identity: {
      ...identity,
      tool: { ...identity.tool, time: 5 },
      staleBrowserHandle: "not an identity",
    },
    answers: [["exact answer"], ["one", "two"]],
    arbitraryRPCParams: { prompt: "not custody" },
  };
  assertEquals(parseReplyCustody(witness), {
    method: "question.reply",
    instance: "secondary",
    identity,
    answers: witness.answers,
  });
  assertEquals(
    parseReplyCustody({ ...witness, method: "question.reject", resend: true }),
    {
      method: "question.reject",
      instance: "secondary",
      identity,
      resend: true,
    },
  );
  assertEquals(
    parseReplyCustody({
      ...witness,
      method: "permission.reply",
      optionId: "reject",
      message: "exact reason",
    }),
    {
      method: "permission.reply",
      instance: "secondary",
      identity,
      optionId: "reject",
      message: "exact reason",
    },
  );
  assertThrows(() => parseReplyCustody({ ...witness, answers: [[null]] }));
  assertThrows(() => parseReplyCustody({ ...witness, resend: false }));
  assertThrows(() =>
    parseReplyCustody({ ...witness, method: "shell.terminate" })
  );
});

Deno.test("restart claims only an exact unclaimed custody receipt and stamps first dispatch", function exactReplyFence() {
  const witness = {
    method: "question.reply" as const,
    instance: "secondary",
    identity,
    answers: [["exact answer"]],
  };
  const record = {
    ...encodeReceiptFields({ kind: "pending-reply-custody", value: witness }),
    execution: "native" as const,
    method: witness.method,
    scope_session: identity.sessionID,
    scope_instance: witness.instance,
    dispatched_at: null,
  };
  const claimed = claimPendingReply(record, witness, "next-run", 123);
  assertEquals(claimed, {
    ...encodeReceiptFields({
      kind: "pending-reply-custody",
      value: { ...witness, resend: true },
    }),
    owner_run: "next-run",
    dispatched_at: 123,
  });
  assertEquals(
    claimPendingReply(
      { ...record, dispatched_at: 12 },
      witness,
      "next-run",
      123,
    ),
    {
      ...claimed,
      dispatched_at: 12,
    },
  );
  assertThrows(
    () =>
      claimPendingReply({ ...record, ...claimed }, witness, "next-run", 123),
    ExecutionFailure,
  );
  assertThrows(
    () =>
      claimPendingReply(
        record,
        { ...witness, answers: [["different answer"]] },
        "next-run",
        123,
      ),
    ExecutionFailure,
  );
  assertThrows(
    () =>
      claimPendingReply(
        { ...record, scope_instance: "other" },
        witness,
        "next-run",
        123,
      ),
    ExecutionFailure,
  );
});

Deno.test("classifyPendingReplyRecovery and stillPendingReplyFailure cover all recovery states", () => {
  for (const restarted of [false, true]) {
    for (const resent of [false, true]) {
      assertEquals(
        classifyPendingReplyRecovery({ offered: false, restarted, resent }),
        "absent",
      );
    }
  }
  assertEquals(
    classifyPendingReplyRecovery({
      offered: true,
      restarted: true,
      resent: false,
    }),
    "replay",
  );
  assertEquals(
    classifyPendingReplyRecovery({
      offered: true,
      restarted: true,
      resent: true,
    }),
    "still-pending",
  );
  assertEquals(
    classifyPendingReplyRecovery({
      offered: true,
      restarted: false,
      resent: false,
    }),
    "still-pending",
  );
  assertEquals(
    classifyPendingReplyRecovery({
      offered: true,
      restarted: false,
      resent: true,
    }),
    "still-pending",
  );

  const permFailure = stillPendingReplyFailure("permission.reply");
  assert(permFailure instanceof ExecutionFailure);
  assertEquals(permFailure.failure.code, "permission.still-pending");
  assertEquals(permFailure.failure.retry, "new-intent");

  for (const method of ["question.reply", "question.reject"] as const) {
    const qFailure = stillPendingReplyFailure(method);
    assert(qFailure instanceof ExecutionFailure);
    assertEquals(qFailure.failure.code, "question.still-pending");
    assertEquals(qFailure.failure.retry, "new-intent");
  }
});

Deno.test("shouldReconcileUnknownEffect permits initial unknown and one post-replay unknown reconciliation", () => {
  const base = {
    dispatched: true,
    recover: false,
    replayed: false,
    reconcileUnknown: true,
    hasCustody: true,
    recoversOnStart: true,
    isUnknownOutcome: true,
  };
  assertEquals(shouldReconcileUnknownEffect(base), true);
  assertEquals(
    shouldReconcileUnknownEffect({ ...base, recover: true, replayed: true }),
    true,
  );
  assertEquals(
    shouldReconcileUnknownEffect({ ...base, recover: true, replayed: false }),
    false,
  );
  assertEquals(
    shouldReconcileUnknownEffect({ ...base, dispatched: false }),
    false,
  );
  assertEquals(
    shouldReconcileUnknownEffect({ ...base, reconcileUnknown: false }),
    false,
  );
  assertEquals(
    shouldReconcileUnknownEffect({ ...base, recoversOnStart: false }),
    false,
  );
  assertEquals(
    shouldReconcileUnknownEffect({
      ...base,
      hasCustody: false,
      recoversOnStart: false,
    }),
    true,
  );
  assertEquals(
    shouldReconcileUnknownEffect({ ...base, isUnknownOutcome: false }),
    false,
  );
});

interface CustodyHarnessBehavior {
  permissionOffered?: () => PermissionRequest | undefined;
  onReplyPermission?: (
    input: PermissionReply,
    operation?: OperationContext,
  ) => Promise<void>;
  questionOffered?: () => boolean;
  onAnswerQuestion?: (
    requestID: string,
    answers?: string[][],
    operation?: OperationContext,
  ) => Promise<void>;
  onUnsettle?: (
    input: { sessionID: string; requestID: string },
    operation: OperationContext,
  ) => void;
}

const sessionID = "tstv1-ses_test";
const permissionReq: PermissionRequest = {
  id: "perm_1",
  sessionID,
  kind: "bash",
  title: "Run command",
  time: 1,
  patterns: ["ls"],
  alwaysPatterns: [],
  options: standardPermissionOptions,
  detail: { kind: "bash", command: "ls" },
};

async function startCustodyNode(
  dbPath: string,
  behavior: CustodyHarnessBehavior,
) {
  const db = new OtkDb(dbPath, [
    requestsMigrations,
    sessionOwnersMigrations,
    permissionMigrations,
  ], { busyms: 5000 });
  const permIdentity = {
    requestID: permissionReq.id,
    sessionID,
    directory: "/native/ask",
  };
  const questionIdentity = {
    requestID: "que_1",
    sessionID,
    directory: "/native/ask",
  };
  const permPort: NonNullable<PermissionsCapability["pendingReply"]> = {
    identify: (requestID) =>
      requestID === permIdentity.requestID ? permIdentity : undefined,
    observed: (id) =>
      id.requestID === permIdentity.requestID
        ? behavior.permissionOffered?.()
        : undefined,
    current: (id) =>
      Promise.resolve(
        id.requestID === permIdentity.requestID
          ? behavior.permissionOffered?.()
          : undefined,
      ),
    terminal: () => Promise.resolve(undefined),
  };
  const questionPort: PendingReplyPort<true> = {
    identify: (requestID) =>
      requestID === questionIdentity.requestID ? questionIdentity : undefined,
    current: (id) =>
      Promise.resolve(
        id.requestID === questionIdentity.requestID &&
          behavior.questionOffered?.()
          ? true
          : undefined,
      ),
    terminal: () => Promise.resolve(undefined),
  };
  const permissionsCapability = {
    listPermissions: () => {
      const offered = behavior.permissionOffered?.();
      return Promise.resolve(offered ? [offered] : []);
    },
    replyPermission: (
      input: PermissionReply,
      operation?: OperationContext,
    ) =>
      behavior.onReplyPermission
        ? behavior.onReplyPermission(input, operation)
        : Promise.resolve(),
    pendingReply: permPort,
  };
  const questionsCapability = {
    listQuestions: () => Promise.resolve([]),
    answerQuestion: (
      requestID: string,
      answers?: string[][],
      operation?: OperationContext,
    ) =>
      behavior.onAnswerQuestion
        ? behavior.onAnswerQuestion(requestID, answers, operation)
        : Promise.resolve(),
    pendingReply: questionPort,
  };
  const base = stub();
  const harness: Harness = {
    ...base,
    capabilities: {
      ...base.capabilities,
      permissions: permissionsCapability,
      questions: questionsCapability,
    },
  };
  const instances = InstanceRegistry.standalone(harness);
  const owner = instances.default;
  const sessionOwners = new SessionOwners(db);
  sessionOwners.claim(owner.descriptor.id, [sessionID], Date.now());
  const ownership = new OwnershipMap(sessionOwners, () => {});
  const registry = new RpcRegistry(harness, db);
  registry.bindSessions(instances, ownership);

  const permStore = new PermissionStore(db);
  const index = new IndexStore();
  index.reset([permissionEntry(sessionID)]);
  const approvals = new PermissionFeature(
    permStore,
    index,
    permissionsCapability,
  );
  registerPermissions(
    registry,
    harness,
    (input, operation, request, custody) =>
      approvals.reply(input, operation, request, custody),
    undefined,
    (input, operation) => {
      behavior.onUnsettle?.(input, operation);
      approvals.unsettleManualStart(
        input.sessionID,
        input.requestID,
        operation,
      );
    },
  );
  registerQuestions(registry, harness);

  const receipts = new Requests(db);
  const coordinator = new RequestCoordinator({
    registry,
    receipts,
    policy: {
      windowms: 10000,
      retentionms: 10000,
      maxpending: 8,
      inputbytes: 10000,
      resultbytes: 10000,
      resumebatch: 8,
      sweepbatch: 8,
      livenessms: 1000,
      stoppingms: 1000,
    },
  });
  const events: RequestEvent[] = [];
  const recipient = {
    send: (event: RequestEvent) => {
      events.push(event);
    },
    lease: { id: "socket", signal: new AbortController().signal, defer() {} },
  };
  await owner.start({} as HarnessSink);
  owner.connectionState = "connected";
  await coordinator.start();
  const window = coordinator.window().id;
  return {
    db,
    receipts,
    permStore,
    approvals,
    coordinator,
    events,
    window,
    async send(
      method: string,
      params: Record<string, unknown>,
      key: string = crypto.randomUUID(),
      clientID: string = crypto.randomUUID(),
    ) {
      const ref = { id: crypto.randomUUID(), key, clientID, window };
      await coordinator.accept(
        "local",
        { t: "request", ref, method, params },
        recipient,
      );
      return ref;
    },
    async close() {
      approvals.close();
      await coordinator.stop();
      await owner.stop();
      await db.close();
    },
  };
}

function abortableHang(signal?: AbortSignal): Promise<void> {
  return new Promise<void>((_resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    signal?.addEventListener(
      "abort",
      () => reject(new DOMException("Aborted", "AbortError")),
      { once: true },
    );
  });
}

test("permission second restart after resend=true terminates with permission.still-pending, unsettles exact owner, and admits changed manual takeover", async () => {
  const dbPath = await fixture();
  let offered: PermissionRequest | undefined = permissionReq;
  const nativeCalls: { optionId: string; message?: string }[] = [];

  // Process 1: initial manual reply dispatches to native and crashes before ack.
  const firstEntered = Promise.withResolvers<void>();
  const p1 = await startCustodyNode(dbPath, {
    permissionOffered: () => offered,
    onReplyPermission: (input, op) => {
      nativeCalls.push({ optionId: input.optionId, message: input.message });
      firstEntered.resolve();
      return abortableHang(op?.signal);
    },
  });
  const ref1 = await p1.send("permission.reply", {
    sessionID,
    requestID: permissionReq.id,
    optionId: "once",
  });
  await firstEntered.promise;
  await p1.close();
  assertEquals(nativeCalls, [{ optionId: "once", message: undefined }]);

  // Process 2: first restart replays once (stamping resend: true) and crashes again before ack.
  const secondEntered = Promise.withResolvers<void>();
  const p2 = await startCustodyNode(dbPath, {
    permissionOffered: () => offered,
    onReplyPermission: (input, op) => {
      nativeCalls.push({ optionId: input.optionId, message: input.message });
      secondEntered.resolve();
      return abortableHang(op?.signal);
    },
  });
  await secondEntered.promise;
  const afterReplayClaim = p2.receipts.get({
    principal: "local",
    client_id: ref1.clientID,
    intent_key: ref1.key,
  })!;
  assertEquals(afterReplayClaim.receipt_kind, "pending-reply-custody");
  assertEquals(
    (JSON.parse(afterReplayClaim.receipt_json!) as PendingReplyCustody).resend,
    true,
  );
  await p2.close();
  assertEquals(nativeCalls.length, 2);

  // Process 3: second restart sees resend=true and permission still offered.
  // Must NOT replay a second time; must unsettle exact owner, fail receipt with
  // permission.still-pending (retry: new-intent), and admit a fresh manual reject.
  const unsettledOwners: string[] = [];
  const p3 = await startCustodyNode(dbPath, {
    permissionOffered: () => offered,
    onUnsettle: (_input, op) => {
      unsettledOwners.push(manualReplyOwner(op.key));
    },
    onReplyPermission: (input) => {
      nativeCalls.push({ optionId: input.optionId, message: input.message });
      offered = undefined;
      return Promise.resolve();
    },
  });
  try {
    await p3.coordinator.idle();
    assertEquals(
      nativeCalls.length,
      2,
      "Must not replay a second time when resend=true",
    );
    assertEquals(unsettledOwners, [
      manualReplyOwner({
        clientID: ref1.clientID,
        key: ref1.key,
        window: ref1.window,
      }),
    ]);
    const failedRec = p3.receipts.get({
      principal: "local",
      client_id: ref1.clientID,
      intent_key: ref1.key,
    })!;
    assertEquals(failedRec.state, "failed");
    assertEquals(failedRec.receipt_kind, null);
    assertEquals(failedRec.receipt_json, null);
    assertEquals(failedRec.error_code, "permission.still-pending");
    assertEquals(failedRec.error_retry, "new-intent");

    // Fresh manual intent choosing a DIFFERENT option (reject with message) succeeds.
    const ref2 = await p3.send("permission.reply", {
      sessionID,
      requestID: permissionReq.id,
      optionId: "reject",
      message: "Stop, do not run",
    });
    await p3.coordinator.idle();
    assertEquals(nativeCalls.at(-1), {
      optionId: "reject",
      message: "Stop, do not run",
    });
    const result2 = p3.events.find((e) =>
      e.t === "request.result" && e.ref.key === ref2.key
    );
    assert(result2?.t === "request.result");
    assertEquals(result2.outcome, { ok: true, result: null });
    assertEquals(p3.permStore.confirmed(sessionID, permissionReq.id), true);
  } finally {
    await p3.close();
  }
});

for (const stillOffered of [true, false]) {
  test(`permission first restart replay interrupted by OperationFailure(unknown) reconciles once to ${stillOffered ? "permission.still-pending" : "resolved-absent"}`, async () => {
    const dbPath = await fixture();
    let offered: PermissionRequest | undefined = permissionReq;
    let calls = 0;

    const firstEntered = Promise.withResolvers<void>();
    const p1 = await startCustodyNode(dbPath, {
      permissionOffered: () => offered,
      onReplyPermission: (_input, op) => {
        calls++;
        firstEntered.resolve();
        return abortableHang(op?.signal);
      },
    });
    const ref1 = await p1.send("permission.reply", {
      sessionID,
      requestID: permissionReq.id,
      optionId: "once",
    });
    await firstEntered.promise;
    await p1.close();
    assertEquals(calls, 1);

    let unsettleCalls = 0;
    const p2 = await startCustodyNode(dbPath, {
      permissionOffered: () => offered,
      onUnsettle: () => {
        unsettleCalls++;
      },
      onReplyPermission: () => {
        calls++;
        if (!stillOffered) offered = undefined;
        return Promise.reject(
          new OperationFailure(
            "unknown",
            "native.unknown",
            new Error("lost replay ack"),
          ),
        );
      },
    });
    try {
      await p2.coordinator.idle();
      assertEquals(calls, 2, "Exactly one replay attempt, never loops");
      const rec = p2.receipts.get({
        principal: "local",
        client_id: ref1.clientID,
        intent_key: ref1.key,
      })!;
      if (stillOffered) {
        assertEquals(unsettleCalls, 1);
        assertEquals(rec.state, "failed");
        assertEquals(rec.error_code, "permission.still-pending");
        assertEquals(rec.error_retry, "new-intent");
      } else {
        assertEquals(unsettleCalls, 0);
        assertEquals(rec.state, "succeeded");
        assertEquals(rec.receipt_kind, "pending-reply-absent");
        assertEquals(JSON.parse(rec.receipt_json!), {
          state: "resolved-absent",
        });
      }
    } finally {
      await p2.close();
    }
  });
}

test("in-process unknown outcome with still-offered ask settles terminally and admits fresh manual reply for permission, question.reply, and question.reject", async () => {
  // 1. permission.reply
  {
    const dbPath = await fixture();
    let offered: PermissionRequest | undefined = permissionReq;
    let calls = 0;
    let unsettled = 0;
    const node = await startCustodyNode(dbPath, {
      permissionOffered: () => offered,
      onUnsettle: () => {
        unsettled++;
      },
      onReplyPermission: () => {
        calls++;
        if (calls === 1) {
          return Promise.reject(
            new OperationFailure("unknown", "native.unknown", undefined),
          );
        }
        offered = undefined;
        return Promise.resolve();
      },
    });
    try {
      const ref1 = await node.send("permission.reply", {
        sessionID,
        requestID: permissionReq.id,
        optionId: "once",
      });
      await node.coordinator.idle();
      assertEquals(calls, 1);
      assertEquals(unsettled, 1);
      const res1 = node.events.find((e) =>
        e.t === "request.result" && e.ref.key === ref1.key
      );
      assert(res1?.t === "request.result" && !res1.outcome.ok);
      assertEquals(res1.outcome.error.code, "permission.still-pending");
      assertEquals(res1.outcome.error.retry, "new-intent");

      const ref2 = await node.send("permission.reply", {
        sessionID,
        requestID: permissionReq.id,
        optionId: "reject",
      });
      await node.coordinator.idle();
      const res2 = node.events.find((e) =>
        e.t === "request.result" && e.ref.key === ref2.key
      );
      assert(res2?.t === "request.result" && res2.outcome.ok);
      assertEquals(calls, 2);
    } finally {
      await node.close();
    }
  }

  // 2. question.reply and question.reject
  for (const method of ["question.reply", "question.reject"] as const) {
    const dbPath = await fixture();
    let offered = true;
    let calls = 0;
    const node = await startCustodyNode(dbPath, {
      questionOffered: () => offered,
      onAnswerQuestion: () => {
        calls++;
        if (calls === 1) {
          return Promise.reject(
            new OperationFailure("unknown", "native.unknown", undefined),
          );
        }
        offered = false;
        return Promise.resolve();
      },
    });
    try {
      const params = method === "question.reply"
        ? { requestID: "que_1", answers: [["yes"]] }
        : { requestID: "que_1" };
      const ref1 = await node.send(method, params);
      await node.coordinator.idle();
      assertEquals(calls, 1);
      const res1 = node.events.find((e) =>
        e.t === "request.result" && e.ref.key === ref1.key
      );
      assert(res1?.t === "request.result" && !res1.outcome.ok);
      assertEquals(res1.outcome.error.code, "question.still-pending");
      assertEquals(res1.outcome.error.retry, "new-intent");

      const ref2 = await node.send(method, params);
      await node.coordinator.idle();
      const res2 = node.events.find((e) =>
        e.t === "request.result" && e.ref.key === ref2.key
      );
      assert(res2?.t === "request.result" && res2.outcome.ok);
      assertEquals(calls, 2);
    } finally {
      await node.close();
    }
  }
});

for (const method of ["question.reply", "question.reject"] as const) {
  test(`${method} second restart after resend=true terminates with question.still-pending and admits fresh manual reply`, async () => {
    const dbPath = await fixture();
    let offered = true;
    let calls = 0;
    const params = method === "question.reply"
      ? { requestID: "que_1", answers: [["first"]] }
      : { requestID: "que_1" };

    const entered1 = Promise.withResolvers<void>();
    const p1 = await startCustodyNode(dbPath, {
      questionOffered: () => offered,
      onAnswerQuestion: (_id, _answers, op) => {
        calls++;
        entered1.resolve();
        return abortableHang(op?.signal);
      },
    });
    const ref1 = await p1.send(method, params);
    await entered1.promise;
    await p1.close();

    const entered2 = Promise.withResolvers<void>();
    const p2 = await startCustodyNode(dbPath, {
      questionOffered: () => offered,
      onAnswerQuestion: (_id, _answers, op) => {
        calls++;
        entered2.resolve();
        return abortableHang(op?.signal);
      },
    });
    await entered2.promise;
    await p2.close();
    assertEquals(calls, 2);

    const p3 = await startCustodyNode(dbPath, {
      questionOffered: () => offered,
      onAnswerQuestion: () => {
        calls++;
        offered = false;
        return Promise.resolve();
      },
    });
    try {
      await p3.coordinator.idle();
      assertEquals(calls, 2, "Must not replay question reply a second time");
      const failedRec = p3.receipts.get({
        principal: "local",
        client_id: ref1.clientID,
        intent_key: ref1.key,
      })!;
      assertEquals(failedRec.state, "failed");
      assertEquals(failedRec.error_code, "question.still-pending");
      assertEquals(failedRec.error_retry, "new-intent");

      const takeoverParams = method === "question.reply"
        ? { requestID: "que_1", answers: [["second"]] }
        : { requestID: "que_1" };
      const ref2 = await p3.send(method, takeoverParams);
      await p3.coordinator.idle();
      const res2 = p3.events.find((e) =>
        e.t === "request.result" && e.ref.key === ref2.key
      );
      assert(res2?.t === "request.result" && res2.outcome.ok);
      assertEquals(calls, 3);
    } finally {
      await p3.close();
    }
  });
}

test("second restart when native proves ask is absent completes with resolved-absent instead of failing", async () => {
  const dbPath = await fixture();
  let offered: PermissionRequest | undefined = permissionReq;
  let calls = 0;

  const entered1 = Promise.withResolvers<void>();
  const p1 = await startCustodyNode(dbPath, {
    permissionOffered: () => offered,
    onReplyPermission: (_input, op) => {
      calls++;
      entered1.resolve();
      return abortableHang(op?.signal);
    },
  });
  const ref1 = await p1.send("permission.reply", {
    sessionID,
    requestID: permissionReq.id,
    optionId: "once",
  });
  await entered1.promise;
  await p1.close();

  const entered2 = Promise.withResolvers<void>();
  const p2 = await startCustodyNode(dbPath, {
    permissionOffered: () => offered,
    onReplyPermission: (_input, op) => {
      calls++;
      entered2.resolve();
      return abortableHang(op?.signal);
    },
  });
  await entered2.promise;
  await p2.close();
  assertEquals(calls, 2);

  // Native settled the ask before process 3 came up.
  offered = undefined;
  let unsettled = 0;
  const p3 = await startCustodyNode(dbPath, {
    permissionOffered: () => offered,
    onUnsettle: () => {
      unsettled++;
    },
  });
  try {
    await p3.coordinator.idle();
    assertEquals(calls, 2);
    assertEquals(unsettled, 0);
    const rec = p3.receipts.get({
      principal: "local",
      client_id: ref1.clientID,
      intent_key: ref1.key,
    })!;
    assertEquals(rec.state, "succeeded");
    assertEquals(rec.receipt_kind, "pending-reply-absent");
    assertEquals(JSON.parse(rec.receipt_json!), { state: "resolved-absent" });
  } finally {
    await p3.close();
  }
});
