// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type {
  Harness,
  HarnessToolAttachment,
  HarnessToolCallResult,
} from "@otk/harness";
import type {
  LedgerState,
  PeerMessageSendResult,
  RequestEvent,
  RpcMethod,
} from "@otk/protocol";
import { OperationFailure } from "@otk/protocol";
import {
  OtkDb,
  permissionMigrations,
  PermissionStore,
  pluginPolicyMigrations,
  promptLedgerMigrations,
  PromptLedgerStore,
  Requests,
  requestsMigrations,
} from "@otk/store";
import {
  IndexStore,
  RequestCoordinator,
  RpcRegistry,
} from "../../../core/mod.ts";
import { PromptLedger } from "../../../core/features/prompt-ledger/ledger.ts";
import type { SessionAdmission } from "../../../core/index/ownership.ts";
import { ExecutionFailure } from "../../../core/requests/failures.ts";
import {
  escapePeerEnvelopeAttribute,
  escapePeerEnvelopeText,
  formatPeerMessageText,
  formatPeerOriginLabel,
  peerMessageIdempotencyFingerprint,
  PeerMessagingFeature,
  peerSentReceipt,
  peerSessionToolDefinitions,
  peerToolError,
  peerToolResult,
  resolvePeerTargetSessionID,
  stripSessionQualifier,
  validatePeerListInput,
  validatePeerSendInput,
} from "../../../core/features/peer-messaging.ts";
import { requestLane } from "../../../core/requests/admission.ts";
import { cfg, fixture } from "./support.ts";
import { stub } from "./rpc_test.ts";
import { test } from "../../support/resources.ts";

const sender = "tstv1-sender", target = "tstv1-target", child = "tstv1-child";
function metadata(id: string, extra = {}) {
  return {
    id,
    directory: "/authoritative",
    projectID: "p",
    title: id,
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "idle" as const,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...extra,
  };
}
function value<T>(result: HarnessToolCallResult): T {
  assertEquals(result.isError, undefined, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}
async function setup() {
  const db = new OtkDb(await fixture(), [
    promptLedgerMigrations,
    pluginPolicyMigrations,
    requestsMigrations,
    permissionMigrations,
  ], { busyms: 5000 });
  const attachments: HarnessToolAttachment[] = [], closed: number[] = [];
  const base = stub({
    prompt: {
      prompt: () => Promise.reject(Error("Unstarted ledger must not POST")),
      abort: () => Promise.resolve(),
    },
    permissions: {
      reply: () => Promise.reject(Error("Peer tools must not reply")),
    } as never,
  });
  const native: Harness = {
    ...base,
    core: {
      ...base.core,
      toolHost: {
        attach(attachment: HarnessToolAttachment) {
          const id = attachments.length;
          attachments.push(attachment);
          return {
            update() {},
            close() {
              closed.push(id);
            },
          };
        },
      },
    },
  };
  const index = new IndexStore(), rpc = new RpcRegistry(native, db);
  for (const id of [sender, target, child]) {
    index.upsertMetadata(
      metadata(id, id === child ? { parentID: target } : {}),
    );
  }
  const ledger = new PromptLedger(rpc, index),
    feature = new PeerMessagingFeature({ rpc, index, ledger });
  feature.subscriptions(sender, 1);
  await feature.start();
  const attachment = attachments[0];
  assert(attachment);
  const call = (
    name: string,
    args: Record<string, unknown>,
    id: string | undefined = sender,
    signal = new AbortController().signal,
  ) =>
    attachment.call(name, args, {
      directory: "/authoritative",
      ...(id === undefined ? {} : { sessionID: id }),
    }, signal);
  return {
    db,
    index,
    rpc,
    ledger,
    feature,
    native,
    attachments,
    closed,
    call,
    store: new PromptLedgerStore<LedgerState>(db),
    async [Symbol.asyncDispose]() {
      await feature.close();
      ledger.close();
      await db.close();
    },
  };
}

test("2.469 helpers resolve qualified and unique raw targets, rejecting inactive or ambiguous sends", () => {
  const index = new IndexStore();
  index.upsertMetadata(metadata(target));
  assertEquals(stripSessionQualifier(target), "target");
  assertEquals(stripSessionQualifier("unqualified"), "unqualified");
  assertEquals(resolvePeerTargetSessionID("target", index), target);
  assertEquals(resolvePeerTargetSessionID(target, index), target);
  index.upsertMetadata(metadata("othv1-target"));
  assertThrows(() => resolvePeerTargetSessionID("target", index));
  index.upsertMetadata(metadata(target, { archived: true }));
  assertThrows(() => resolvePeerTargetSessionID(target, index));
  assertEquals(
    resolvePeerTargetSessionID(target, index, { allowInactive: true }),
    target,
  );
  index.remove(target);
  assertEquals(
    resolvePeerTargetSessionID(target, index, { allowInactive: true }),
    target,
  );
  assertThrows(() => resolvePeerTargetSessionID(target, index));
});

test("2.469 envelope helpers escape attributes and text without allowing XML breakout", () => {
  assertEquals(escapePeerEnvelopeText("&<>"), "&amp;&lt;&gt;");
  assertEquals(
    escapePeerEnvelopeAttribute("&<>\"'\n\r\t"),
    "&amp;&lt;&gt;&quot;&apos;&#10;&#13;&#9;",
  );
  assertEquals(formatPeerOriginLabel("Sender", sender), "From Sender");
  assertEquals(formatPeerOriginLabel("", sender), `From ${sender}`);
  const formatted = formatPeerMessageText({
    senderSessionID: sender,
    label: '" /><evil>',
    kind: "handoff",
    text: "</peer-message><evil>&",
  });
  assert(formatted.includes('label="&quot; /&gt;&lt;evil&gt;"'));
  assert(formatted.includes("&lt;/peer-message&gt;&lt;evil&gt;&amp;"));
  assertEquals(formatted.match(/<\/peer-message>/g)?.length, 1);
});

test("2.469 logical fingerprints include routing, sender, kind, delivery and original text", async () => {
  const input = {
    targetSessionID: target,
    senderSessionID: sender,
    kind: "message" as const,
    delivery: "queue" as const,
    text: "original",
  };
  const first = await peerMessageIdempotencyFingerprint(input);
  assertEquals(await peerMessageIdempotencyFingerprint({ ...input }), first);
  for (
    const change of [
      { targetSessionID: child },
      { senderSessionID: child },
      { kind: "handoff" as const },
      { delivery: "steer" as const },
      { text: "different" },
    ]
  ) {
    assert(
      (await peerMessageIdempotencyFingerprint({ ...input, ...change })) !==
        first,
    );
  }
});

test("2.469 input and receipt helpers preserve defaults and reject invalid fields", () => {
  assertEquals(validatePeerSendInput({ toSessionID: target, text: "hi" }), {
    toSessionID: target,
    text: "hi",
    kind: "message",
    delivery: "queue",
  });
  assertEquals(validatePeerListInput({}), { limit: 20 });
  assertEquals(validatePeerListInput({ limit: 2, query: "s" }), {
    limit: 2,
    query: "s",
  });
  for (
    const input of [
      {},
      { toSessionID: target, text: "" },
      { toSessionID: target, text: "hi", delivery: "bad" },
      { toSessionID: target, text: "hi", kind: "bad" },
      { toSessionID: target, text: "hi", idempotencyKey: "" },
    ]
  ) assertThrows(() => validatePeerSendInput(input));
  for (const limit of [0, 101, 1.5, "2"]) {
    assertThrows(() => validatePeerListInput({ limit }));
  }
  const receipt = {
    targetSessionID: target,
    messageID: "msg_test",
    state: { phase: "admitted" as const },
    deduplicated: true as const,
  };
  assertEquals(
    peerSentReceipt({ ...receipt, text: "must not persist" }),
    receipt,
  );
  assertThrows(() => peerSentReceipt({ ...receipt, deduplicated: false }));
  assertThrows(() =>
    peerSentReceipt({ ...receipt, state: { phase: "invalid" } })
  );
  assertThrows(() => peerSentReceipt({ ...receipt, targetSessionID: "raw" }));
  assertEquals(peerToolResult({ ok: true }), {
    content: [{ type: "text", text: '{"ok":true}' }],
  });
  assertEquals(peerToolError(Error("owned")), {
    content: [{ type: "text", text: "owned" }],
    isError: true,
  });
  assertEquals(peerToolError(null).isError, true);
  assertEquals(
    peerSessionToolDefinitions().map((
      tool,
    ) => [tool.name, !!tool.readOnlyHint]),
    [["send_session_message", false], ["check_session_message", true], [
      "list_peer_sessions",
      true,
    ]],
  );
});

test("2.469 all tools fail closed without caller identity or with a foreign directory", async () => {
  await using f = await setup();
  for (const tool of peerSessionToolDefinitions()) {
    const missing = await f.attachments[0].call(tool.name, {}, {
      directory: "/authoritative",
    }, new AbortController().signal);
    assertEquals(missing.isError, true);
    assert(missing.content[0].text.includes("sending session"));
  }
  f.index.upsertMetadata(metadata(child, { directory: "/foreign" }));
  assertEquals((await f.call("list_peer_sessions", {}, child)).isError, true);
  assertEquals((await f.call("unknown", {})).isError, true);
  assertEquals(f.store.live(target), []);
});

for (const auto of [false, true]) {
  test(`2.469 peer tools preserve root and subagent pending requests and auto policy (${auto})`, async () => {
    await using f = await setup();
    const policies = new PermissionStore(f.db);
    policies.setAuto(target, auto);
    policies.setAuto(child, auto);
    f.index.upsertMetadata(
      metadata(target, {
        attention: {
          permissions: 1,
          questions: 0,
          childPermissions: 1,
          childQuestions: 0,
        },
      }),
    );
    f.index.upsertMetadata(
      metadata(child, {
        parentID: target,
        attention: {
          permissions: 1,
          questions: 0,
          childPermissions: 0,
          childQuestions: 0,
        },
      }),
    );
    const before = [f.index.getMetadata(target), f.index.getMetadata(child)];
    for (const toSessionID of [target, child]) {
      const sent = value<PeerMessageSendResult>(
        await f.call("send_session_message", {
          toSessionID,
          text: "hello",
          idempotencyKey: "once",
        }),
      );
      assertEquals(sent.targetSessionID, toSessionID);
      assertEquals(sent.state.phase, "admitted");
      assertEquals(f.store.get(toSessionID, sent.messageID)?.origin, {
        kind: "peer",
        senderSessionID: sender,
        label: `From ${sender}`,
        messageKind: "message",
        idempotencyKey: "once",
      });
      assertEquals(
        value(
          await f.call("send_session_message", {
            toSessionID,
            text: "hello",
            idempotencyKey: "once",
          }),
        ),
        { ...sent, deduplicated: true },
      );
      assertEquals(
        (await f.call("send_session_message", {
          toSessionID,
          text: "changed",
          idempotencyKey: "once",
        })).isError,
        true,
      );
      assertEquals(
        value(
          await f.call("check_session_message", {
            targetSessionID: toSessionID,
            messageID: sent.messageID,
          }),
        ),
        sent,
      );
      assertEquals(
        value(
          await f.call("check_session_message", {
            targetSessionID: toSessionID,
            messageID: sent.messageID,
          }, child),
        ),
        null,
      );
      assertEquals(
        await f.rpc.prepare("session.outbox.recall", {
          sessionID: toSessionID,
          messageID: sent.messageID,
        }).run(),
        { recalled: false },
      );
    }
    assertEquals(
      [f.index.getMetadata(target), f.index.getMetadata(child)],
      before,
    );
    assertEquals(policies.sessionPolicy(target), auto);
    assertEquals(policies.sessionPolicy(child), auto);
  });
}

test("2.469 status resolves archived, deleted and evicted qualified targets after restart", async () => {
  await using f = await setup();
  const sent = value<PeerMessageSendResult>(
    await f.call("send_session_message", {
      toSessionID: "target",
      text: "durable",
    }),
  );
  assertEquals(sent.targetSessionID, target);
  for (const extra of [{ archived: true }, { archived: false }]) {
    f.index.upsertMetadata(metadata(target, extra));
    if (!extra.archived) {
      const entry = f.index.snapshotEntry(target)!;
      f.index.applyDigest({
        id: target,
        revision: entry.digest.revision + 1,
        summary: entry.digest,
        turns: { upsert: {}, remove: [] },
        deleted: { at: 1, how: "provider" },
      });
    }
    assertEquals(
      value(
        await f.call("check_session_message", {
          targetSessionID: target,
          messageID: sent.messageID,
        }),
      ),
      sent,
    );
    assertEquals(
      (await f.call("send_session_message", {
        toSessionID: target,
        text: "no",
      })).isError,
      true,
    );
  }
  f.index.remove(target);
  await f.feature.close();
  const next = new PeerMessagingFeature({
    rpc: new RpcRegistry(f.native, f.db),
    index: f.index,
    ledger: f.ledger,
  });
  try {
    next.subscriptions(sender, 1);
    await next.start();
    const attachment = f.attachments.at(-1)!;
    assertEquals(
      value(
        await attachment.call(
          "check_session_message",
          { targetSessionID: target, messageID: sent.messageID },
          { directory: "/authoritative", sessionID: sender },
          new AbortController().signal,
        ),
      ),
      sent,
    );
  } finally {
    await next.close();
  }
});

test("2.469 list peers is bounded metadata only, with filters and no inactive rows", async () => {
  await using f = await setup();
  f.index.upsertMetadata(metadata("tstv1-archived", { archived: true }));
  const rows = value<unknown>(
    await f.call("list_peer_sessions", { limit: 1, query: "target" }),
  );
  assertEquals(rows, [{
    sessionID: target,
    title: target,
    directory: "/authoritative",
    status: "idle",
  }]);
});

test("2.469 scope retirement aborts pending preparation and fences stale calls", async () => {
  await using f = await setup();
  const entered = Promise.withResolvers<void>();
  f.native.core.getSession = (_id, signal) =>
    new Promise((_resolve, reject) => {
      entered.resolve();
      signal?.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
  const pending = f.call("send_session_message", {
    toSessionID: target,
    text: "fenced",
  });
  await entered.promise;
  f.feature.instanceConnection("", "unavailable");
  assertEquals((await pending).isError, true);
  assertEquals((await f.call("list_peer_sessions", {})).isError, true);
  assertEquals(f.store.live(target), []);
  assertEquals(f.closed, [0]);
});

for (
  const phase of ["retired", "known", "missing", "claim", "foreign"] as const
) {
  test(`2.472 peer target admission distinguishes ${phase} publication from foreign ownership`, async function peerPublicationAdmission() {
    await using f = await setup();
    if (phase !== "known") f.index.remove(target);
    let active = phase !== "retired";
    const scope: SessionAdmission = {
      instanceID: "standalone",
      generation: 1,
      active: () => active,
      owns: () => false,
      allows: () => true,
      claim: () => {
        if (phase !== "foreign") active = false;
        return false;
      },
    };
    f.rpc.sessionAdmission = scope;
    f.native.core.identities = () => {
      if (phase === "missing") active = false;
      return Promise.resolve(
        phase === "missing"
          ? []
          : [{ id: target, directory: "/authoritative" }],
      );
    };
    f.native.core.getSession = () =>
      Promise.reject(new Error("Rejected admission must not read the target"));
    const error = await assertRejects(() => f.ledger.preparePeerTarget(target));
    if (phase === "foreign") {
      assert(error instanceof ExecutionFailure);
      assertEquals(error.failure.code, "session.owner");
      assertEquals(error.failure.retry, "none");
    } else {
      assert(error instanceof OperationFailure);
      assertEquals(error.outcome, "rejected");
      assertEquals(error.code, "instance.unavailable");
    }
    assertEquals(f.store.live(target), []);
  });
}

test("2.469 RequestCoordinator persists fresh and deduplicated send receipts and scopes interactive status", async () => {
  await using f = await setup();
  const receipts = new Requests(f.db),
    coordinator = new RequestCoordinator({
      registry: f.rpc,
      receipts,
      policy: cfg().requests,
    });
  await coordinator.start();
  const window = coordinator.window(), clientID = crypto.randomUUID();
  async function execute(method: RpcMethod, params: Record<string, unknown>) {
    const events: RequestEvent[] = [],
      ref = {
        id: crypto.randomUUID(),
        clientID,
        key: crypto.randomUUID(),
        window: window.id,
      };
    await coordinator.accept("local", { t: "request", ref, method, params }, {
      send: (event) => events.push(event),
      lease: {
        id: "peer-test",
        signal: new AbortController().signal,
        defer() {},
      },
    });
    await coordinator.idle();
    const result = events.at(-1);
    assert(
      result?.t === "request.result" && result.outcome.ok,
      JSON.stringify(events),
    );
    return {
      result: result.outcome.result,
      record: receipts.get({
        principal: "local",
        client_id: clientID,
        intent_key: ref.key,
      }),
    };
  }
  try {
    const input = {
      senderSessionID: sender,
      toSessionID: target,
      text: "RPC",
      idempotencyKey: "rpc",
    };
    const sent = await execute("session.peer.send", input);
    assertEquals(sent.record?.receipt_kind, "peer-message-sent");
    assertEquals(JSON.parse(sent.record!.receipt_json!), sent.result);
    const again = await execute("session.peer.send", input);
    assertEquals(again.result, {
      ...sent.result as PeerMessageSendResult,
      deduplicated: true,
    });
    assertEquals(JSON.parse(again.record!.receipt_json!), again.result);
    assertEquals(
      (await execute("session.peer.status", {
        targetSessionID: target,
        messageID: (sent.result as PeerMessageSendResult).messageID,
      })).result,
      sent.result,
    );
    const policy = f.rpc.policy("session.peer.status")!;
    assertEquals(
      requestLane(policy, { method: "session.peer.status" }),
      "foreground",
    );
    assertEquals(
      f.rpc.prepare("session.peer.send", input).scope.sessionID,
      target,
    );
    assertThrows(() =>
      f.rpc.prepare("session.peer.send", { ...input, toSessionID: "raw" })
    );
  } finally {
    await coordinator.stop();
  }
});
