// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { NativeMetadata } from "../native-metadata.ts";
import type { EventDispatchPressure } from "../native-policies.ts";
import type { V2Event } from "../stream.ts";
import { registration } from "../registration.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { cfg } from "../../../tests/support/config.ts";
import { resources, tempDir, test } from "../../../tests/support/resources.ts";
import { waitFor } from "../../../tests/support/opencode.ts";
import {
  clearStaleContinuationCompletion,
  settledCompletionState,
} from "../completion-provenance.ts";
import { isInertSyntheticInboxItem } from "../shells.ts";
import {
  isUnsupportedWaitError,
  isWakeRouteUnsupported,
  V2Client,
  V2HttpFailure,
  V2MissingSession,
} from "../client.ts";
import {
  applyInboxDeliveryChange,
  deriveInboxMessage,
  isActionableInboxType,
} from "../classify.ts";
import { nativeMessageFact } from "../transcript-reports.ts";
import {
  isInboxConflictFailure,
  isInboxUpdateUnsupported,
  resumeInboxViaDeliveryUpdate,
  resumeSessionQueue,
  selectResumeTarget,
} from "../queue-resume.ts";
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import { Messages } from "../messages.ts";

Deno.test("isInertSyntheticInboxItem excludes all inert synthetic rows while preserving job/subagent wakes", () => {
  assertEquals(
    isInertSyntheticInboxItem({
      type: "synthetic",
      payload: { metadata: { source: "shell", shellID: "sh_1" } },
    }),
    true,
  );
  assertEquals(
    isInertSyntheticInboxItem({
      type: "synthetic",
      payload: { metadata: { source: "fork" } },
    }),
    true,
  );
  assertEquals(
    isInertSyntheticInboxItem({
      type: "synthetic",
      payload: { text: "Server restarted" },
    }),
    true,
  );
  assertEquals(
    isInertSyntheticInboxItem({
      type: "synthetic",
      payload: { metadata: { source: "shell", jobID: "job_1" } },
    }),
    false,
  );
  assertEquals(
    isInertSyntheticInboxItem({
      type: "synthetic",
      payload: { metadata: { source: "subagent" } },
    }),
    false,
  );
  assertEquals(
    isInertSyntheticInboxItem({ type: "user", payload: { text: "hi" } }),
    false,
  );
});

Deno.test("settledCompletionState keeps stranded inbox idle, withholds confirmed, and gates busyAfterTerminal on canConfirmTerminal", () => {
  // Stranded actionable inbox while settled & inactive: idle (continuation: []), unconfirmed -> undefined
  assertEquals(
    settledCompletionState({
      active: false,
      busyAfterTerminal: false,
      terminal: 100,
      nativeTerminal: 100,
      outcome: "succeeded",
      canConfirmTerminal: true,
      inboxAvailable: true,
      hasActionableInbox: true,
      jobPending: [],
    }),
    undefined,
  );
  // Succeeded terminal with empty inbox and matching terminal confirms cleanly.
  assertEquals(
    settledCompletionState({
      active: false,
      busyAfterTerminal: false,
      terminal: 100,
      nativeTerminal: 100,
      outcome: "succeeded",
      canConfirmTerminal: true,
      inboxAvailable: true,
      hasActionableInbox: false,
      jobPending: [],
    }),
    { pending: [], continuation: [], confirmed: 100 },
  );
  // Interrupted/shutdown turn with stale time.busy > terminal must NOT leave native-start wedged when canConfirmTerminal is false.
  assertEquals(
    settledCompletionState({
      active: false,
      busyAfterTerminal: true,
      terminal: 100,
      nativeTerminal: 100,
      outcome: "interrupted",
      canConfirmTerminal: false,
      inboxAvailable: true,
      hasActionableInbox: true,
      jobPending: [],
    }),
    undefined,
  );
  // Succeeded terminal with genuine busyAfterTerminal keeps native-start in pending.
  assertEquals(
    settledCompletionState({
      active: false,
      busyAfterTerminal: true,
      terminal: 100,
      nativeTerminal: 100,
      outcome: "succeeded",
      canConfirmTerminal: true,
      inboxAvailable: true,
      hasActionableInbox: false,
      jobPending: [],
    }),
    { pending: ["native-start"], continuation: [] },
  );
  // Active coordinator still reports native-start continuation.
  assertEquals(
    settledCompletionState({
      active: true,
      busyAfterTerminal: false,
      canConfirmTerminal: false,
      inboxAvailable: true,
      hasActionableInbox: true,
      jobPending: [],
    }),
    { pending: ["native-start"], continuation: ["native-start"] },
  );
});

Deno.test("clearStaleContinuationCompletion strips both native-admission and native-start and deletes empty entries", () => {
  assertEquals(clearStaleContinuationCompletion(undefined), undefined);
  assertEquals(
    clearStaleContinuationCompletion({
      pending: ["native-admission", "native-start"],
      continuation: ["native-admission"],
    }),
    undefined,
  );
  assertEquals(
    clearStaleContinuationCompletion({
      pending: ["native-admission", "result:job_1", "native-start"],
      continuation: ["native-start"],
    }),
    { pending: ["result:job_1"], continuation: [] },
  );
  assertEquals(
    clearStaleContinuationCompletion({
      pending: ["native-start"],
      continuation: ["native-start"],
      confirmed: 200,
    }),
    { pending: [], continuation: [], confirmed: 200 },
  );
});

Deno.test("isWakeRouteUnsupported and isUnsupportedWaitError distinguish unsupported routes from missing sessions", () => {
  assertEquals(isWakeRouteUnsupported(404), true);
  assertEquals(isWakeRouteUnsupported(405), true);
  assertEquals(isWakeRouteUnsupported(501), true);
  assertEquals(isWakeRouteUnsupported(404, "SessionNotFoundError"), false);
  assertEquals(isWakeRouteUnsupported(500), false);

  assertEquals(
    isUnsupportedWaitError(
      new OperationFailure("unknown", "native.unknown", undefined, {
        status: 404,
      }),
    ),
    true,
  );
  assertEquals(
    isUnsupportedWaitError(
      new OperationFailure(
        "unknown",
        "native.unknown",
        new V2HttpFailure(405, { message: "Method Not Allowed" }),
      ),
    ),
    true,
  );
  assertEquals(
    isUnsupportedWaitError(
      new OperationFailure("unknown", "native.unknown", {
        response: { status: 501 },
      }),
    ),
    true,
  );
  assertEquals(
    isUnsupportedWaitError(new V2MissingSession()),
    false,
  );
  assertEquals(
    isUnsupportedWaitError(
      new OperationFailure("unknown", "native.unknown", {
        _tag: "SessionNotFoundError",
        status: 404,
      }),
    ),
    false,
  );
  assertEquals(
    isUnsupportedWaitError(
      new OperationFailure("unknown", "native.unknown", undefined, {
        status: 500,
      }),
    ),
    false,
  );
});

Deno.test("classify and transcript-reports preserve inbox delivery for user, compaction, and move, excluding synthetic", () => {
  assertEquals(isActionableInboxType("user"), true);
  assertEquals(isActionableInboxType("compaction"), true);
  assertEquals(isActionableInboxType("move"), true);
  assertEquals(isActionableInboxType("synthetic"), false);

  const userItem = {
    id: "in_user",
    type: "user",
    delivery: "queue",
    payload: { text: "hello" },
  };
  const updated = applyInboxDeliveryChange(userItem, "steer");
  assertEquals(updated.delivery, "steer");
  assertEquals(userItem.delivery, "queue");

  const userMsg = deriveInboxMessage("in_user", updated, 10, "opcv2-ses_1", {
    order: 1,
  });
  assertEquals(userMsg.role, "user");
  if (userMsg.role === "user") {
    assertEquals(userMsg.inbox, { delivery: "steer" });
  }

  const compactionMsg = deriveInboxMessage(
    "in_cmp",
    {
      id: "in_cmp",
      type: "compaction",
      delivery: "queue",
      payload: {},
    },
    11,
    "opcv2-ses_1",
    { order: 2 },
  );
  assertEquals(compactionMsg.role, "context");
  if (compactionMsg.role === "context") {
    assertEquals(compactionMsg.inbox, { delivery: "queue" });
  }
  assertEquals(nativeMessageFact(compactionMsg).deliveryMode, "queue");

  const moveMsg = deriveInboxMessage(
    "in_mv",
    {
      id: "in_mv",
      type: "move",
      delivery: "steer",
      payload: { location: { directory: "/repo" } },
    },
    12,
    "opcv2-ses_1",
    { order: 3 },
  );
  assertEquals(moveMsg.role, "context");
  if (moveMsg.role === "context") {
    assertEquals(moveMsg.inbox, { delivery: "steer" });
  }
  assertEquals(nativeMessageFact(moveMsg).deliveryMode, "steer");

  const syntheticMsg = deriveInboxMessage(
    "in_syn",
    {
      id: "in_syn",
      type: "synthetic",
      delivery: "steer",
      payload: { text: "notice" },
    },
    13,
    "opcv2-ses_1",
    { order: 4 },
  );
  assertEquals(
    "inbox" in syntheticMsg ? syntheticMsg.inbox : undefined,
    undefined,
  );
  assertEquals(nativeMessageFact(syntheticMsg).deliveryMode, undefined);
});

Deno.test("selectResumeTarget matches SessionInbox.plan() order and excludes synthetic items", () => {
  // Synthetic-only returns undefined.
  assertEquals(
    selectResumeTarget([
      { id: "s1", type: "synthetic", delivery: "steer" },
      { id: "s2", type: "synthetic", delivery: "queue" },
    ]),
    undefined,
  );
  // Steer compaction precedes leading steer user prompts.
  assertEquals(
    selectResumeTarget([
      { id: "u1", type: "user", delivery: "steer" },
      { id: "c1", type: "compaction", delivery: "steer" },
    ])?.id,
    "c1",
  );
  // Never pull steer compaction across a steer move: leading user prompt wins before move.
  assertEquals(
    selectResumeTarget([
      { id: "u1", type: "user", delivery: "steer" },
      { id: "m1", type: "move", delivery: "steer" },
      { id: "c1", type: "compaction", delivery: "steer" },
    ])?.id,
    "u1",
  );
  // Leading steer move with no leading users runs first.
  assertEquals(
    selectResumeTarget([
      { id: "m1", type: "move", delivery: "steer" },
      { id: "u1", type: "user", delivery: "steer" },
    ])?.id,
    "m1",
  );
  // With no steers, pick oldest queue head regardless of kind (move or compaction before user).
  assertEquals(
    selectResumeTarget([
      { id: "s1", type: "synthetic", delivery: "steer" },
      { id: "m1", type: "move", delivery: "queue" },
      { id: "u1", type: "user", delivery: "queue" },
    ])?.id,
    "m1",
  );
  assertEquals(
    selectResumeTarget([
      { id: "c1", type: "compaction", delivery: "queue" },
      { id: "u1", type: "user", delivery: "queue" },
    ])?.id,
    "c1",
  );
  assertEquals(
    selectResumeTarget([
      { id: "u1", type: "user", delivery: "queue" },
      { id: "u2", type: "user", delivery: "steer" },
    ])?.id,
    "u2",
  );
});

Deno.test("isInboxConflictFailure and isInboxUpdateUnsupported classify HTTP errors accurately", () => {
  assertEquals(
    isInboxConflictFailure(
      new OperationFailure("rejected", "native.rejected", undefined, {
        status: 409,
      }),
    ),
    true,
  );
  assertEquals(
    isInboxConflictFailure(
      new V2HttpFailure(409, { message: "Conflict" }, "ConflictError"),
    ),
    true,
  );
  assertEquals(
    isInboxConflictFailure(
      new OperationFailure("rejected", "native.rejected", undefined, {
        status: 404,
      }),
    ),
    false,
  );
  assertEquals(
    isInboxUpdateUnsupported(
      new OperationFailure("rejected", "native.rejected", undefined, {
        status: 405,
      }),
    ),
    true,
  );
  assertEquals(isInboxUpdateUnsupported(new V2MissingSession()), false);
});

test("postOptionalSessionWake prefers /wake, caches unsupported per generation, and resumeInboxViaDeliveryUpdate surfaces Step 2 failure", async () => {
  let wakeMode: "ok" | "404" | "missing" = "ok";
  let wakeCalls = 0;
  const patches: { path: string; delivery: string }[] = [];
  let patchStep = 0;
  let failStep2 = false;
  let active = false;
  let reverted = false;
  let inboxItems: Record<string, unknown>[] = [];

  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/session/ses_q/wake" && request.method === "POST") {
        wakeCalls++;
        if (wakeMode === "ok") return new Response(null, { status: 204 });
        if (wakeMode === "missing") {
          return Response.json(
            { _tag: "SessionNotFoundError", message: "missing" },
            { status: 404 },
          );
        }
        return new Response("Not Found", { status: 404 });
      }
      if (path === "/api/session/ses_q" && request.method === "GET") {
        return Response.json({
          data: {
            id: "ses_q",
            projectID: "p",
            location: { directory: "/repo" },
            title: "Queue",
            time: { created: 1, updated: 1 },
            ...(reverted ? { revert: { messageID: "msg_rev" } } : {}),
          },
        });
      }
      if (path === "/api/session/active") {
        return Response.json({ data: active ? { ses_q: {} } : {} });
      }
      if (path === "/api/session/ses_q/inbox" && request.method === "GET") {
        return Response.json({ data: inboxItems });
      }
      if (
        path.startsWith("/api/session/ses_q/inbox/") &&
        request.method === "PATCH"
      ) {
        const body = await request.json() as { delivery: string };
        patches.push({ path, delivery: body.delivery });
        patchStep++;
        if (failStep2 && patchStep === 2) {
          return Response.json(
            { message: "Wake crashed" },
            { status: 500 },
          );
        }
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
  );
  resources().defer("queue-resume server", () => server.shutdown());

  const makeClient = () =>
    new V2Client(
      {
        endpoint: { url: `http://127.0.0.1:${server.addr.port}` },
        version: "2.5.1",
        pid: 1,
      },
      5_000,
      new AbortController().signal,
    );

  // 1. Upstream /wake works and avoids PATCH fallback.
  const c1 = makeClient();
  const r1 = new Messages(() => c1);
  inboxItems = [
    {
      id: "in_1",
      type: "user",
      delivery: "queue",
      payload: { text: "hi" },
      time: { created: 1 },
    },
  ];
  assertEquals(
    await resumeSessionQueue({ client: () => c1, reader: r1 }, "opcv2-ses_q"),
    { outcome: "resumed" },
  );
  assertEquals(wakeCalls, 1);
  assertEquals(patches.length, 0);

  // 2. Staged revert is rejected; active returns already-running; synthetic-only returns empty.
  reverted = true;
  await assertRejects(
    () => resumeSessionQueue({ client: () => c1, reader: r1 }, "opcv2-ses_q"),
    OperationFailure,
  );
  reverted = false;
  active = true;
  assertEquals(
    await resumeSessionQueue({ client: () => c1, reader: r1 }, "opcv2-ses_q"),
    { outcome: "already-running" },
  );
  active = false;
  inboxItems = [
    {
      id: "in_syn",
      type: "synthetic",
      delivery: "steer",
      payload: { text: "fork" },
      time: { created: 1 },
    },
  ];
  assertEquals(
    await resumeSessionQueue({ client: () => c1, reader: r1 }, "opcv2-ses_q"),
    { outcome: "empty" },
  );

  // 3. Unsupported /wake caches unsupported per client generation and falls back to queue->steer.
  wakeMode = "404";
  wakeCalls = 0;
  const c2 = makeClient();
  const r2 = new Messages(() => c2);
  inboxItems = [
    {
      id: "in_q",
      type: "user",
      delivery: "queue",
      payload: { text: "queued" },
      time: { created: 2 },
    },
  ];
  assertEquals(
    await resumeSessionQueue({ client: () => c2, reader: r2 }, "opcv2-ses_q"),
    { outcome: "resumed" },
  );
  assertEquals(wakeCalls, 1);
  assertEquals(patches, [
    { path: "/api/session/ses_q/inbox/in_q", delivery: "steer" },
  ]);

  // Second call on same generation skips /wake (cached unsupported) and runs steer->queue->steer.
  patches.length = 0;
  patchStep = 0;
  inboxItems = [
    {
      id: "in_s",
      type: "user",
      delivery: "steer",
      payload: { text: "steered" },
      time: { created: 3 },
    },
  ];
  assertEquals(
    await resumeSessionQueue({ client: () => c2, reader: r2 }, "opcv2-ses_q"),
    { outcome: "resumed" },
  );
  assertEquals(wakeCalls, 1);
  assertEquals(patches, [
    { path: "/api/session/ses_q/inbox/in_s", delivery: "queue" },
    { path: "/api/session/ses_q/inbox/in_s", delivery: "steer" },
  ]);

  // 4. Step 2 failure surfaces explicit reason + recovery.
  patches.length = 0;
  patchStep = 0;
  failStep2 = true;
  const step2Error = await assertRejects(
    () =>
      resumeInboxViaDeliveryUpdate(c2, "ses_q", {
        id: "in_s",
        type: "user",
        delivery: "steer",
      }),
    OperationFailure,
  );
  assertEquals(step2Error.code, "session.queue.step2-failed");
  assertEquals(
    step2Error.facts?.reason,
    "The queued message was moved to queue mode, but waking the session failed.",
  );
  assertEquals(
    step2Error.facts?.recovery,
    "Click Resume queue again to steer and wake the session.",
  );

  // 5. SessionNotFoundError on /wake throws V2MissingSession instead of caching unsupported.
  wakeMode = "missing";
  const c3 = makeClient();
  await assertRejects(
    () => c3.postOptionalSessionWake("ses_q"),
    V2MissingSession,
  );
});

test("V2 settles stranded inbox admission to idle on interrupted turn with stale time.busy > terminal and handles inbox.delivery.changed", async () => {
  const root = await tempDir("v2-idle-queue-");
  const rows = new Map<string, NativeMetadata>();
  const ops: Array<{ sessionID: string; op: unknown }> = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let pressure: EventDispatchPressure | undefined;
  let inboxReads = 0;
  let active = false;
  let outcome = "interrupted";
  let idle = 100;
  let busy = 250; // Stale time.busy > terminal on interrupted turn!
  let inboxItems: Record<string, unknown>[] = [
    {
      id: "in_page",
      type: "user",
      delivery: "queue",
      payload: { text: "From page" },
      time: { created: 150 },
    },
  ];
  function push(event: V2Event) {
    assert(controller);
    controller.enqueue(
      new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`),
    );
  }
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.5.1", pid: 42 });
      }
      if (path === "/api/debug/location") {
        return Response.json([{ directory: "/repo" }]);
      }
      if (path === "/api/session/active") {
        return Response.json({ data: active ? { ses_q: {} } : {} });
      }
      if (path === "/api/project") return Response.json([]);
      if (path === "/api/experimental/session/ses_q/wait") {
        return new Response(null, { status: 204 });
      }
      if (
        path === "/api/experimental/job" || path === "/api/shell" ||
        path === "/api/permission/request" || path === "/api/form"
      ) return Response.json({ data: [] });
      if (path.endsWith("/inbox")) {
        inboxReads++;
        return Response.json({ data: inboxItems });
      }
      if (path === "/api/session/ses_q") {
        return Response.json({
          data: {
            id: "ses_q",
            projectID: "p",
            location: { directory: "/repo" },
            title: "Stranded",
            outcome,
            time: { created: 1, updated: idle, busy, idle },
          },
        });
      }
      if (path.endsWith("/message")) {
        return Response.json({
          data: [{
            id: "msg_1",
            type: "user",
            text: "first",
            time: { created: 50 },
          }],
          cursor: {},
        });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(stream) {
              controller = stream;
              push({ type: "server.connected", data: {} });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  resources().defer("idle-queue server", () => server.shutdown());

  const serviceFile = root + "/service.json";
  const settings = cfg();
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.5.1",
      pid: 42,
    }),
  );
  const publication = testPublication(settings.messages);
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      activityReviewMs: 60_000,
    },
    {},
    publication,
    undefined,
    undefined,
    undefined,
    (value) => {
      pressure = value;
    },
  );
  resources().defer("idle-queue host", () => host.core.stop());

  await host.core.start({
    retainedSessions: ["opcv2-ses_q"],
    connection() {},
    indexReset() {},
    indexRemove() {},
    content(sessionID, op) {
      ops.push({ sessionID, op });
    },
    invalidate() {},
    bootstrapComplete() {},
    indexUpsert(row) {
      rows.set(row.id, row);
    },
  });

  const send = async (event: V2Event) => {
    const handled = pressure?.handled ?? 0;
    push(event);
    await waitFor(() => pressure?.handled ?? 0, (n) => n > handled);
  };

  await waitFor(
    () => rows.get("opcv2-ses_q"),
    (row) => row?.activity?.terminal === 100,
  );

  // 1. Enqueue a live user item on an interrupted turn with stale time.busy > terminal.
  // Unconditional #confirmCompletion settles native-admission to idle (completion === undefined)
  // without leaving native-start wedged.
  await send({
    type: "session.inbox.enqueued",
    created: 260,
    data: {
      sessionID: "ses_q",
      inboxID: "in_live",
      item: {
        id: "in_live",
        type: "user",
        delivery: "queue",
        payload: { text: "Live queued" },
      },
    },
  });
  await waitFor(
    () => rows.get("opcv2-ses_q"),
    (row) =>
      row?.status === "idle" &&
      !row.activity?.completion?.continuation?.length &&
      !row.activity?.completion?.pending?.length,
  );

  // 2a. Truly unsubscribed session (not held/subscribed) receives delivery.changed -> zero inbox reads.
  const readsBeforeUnsub = inboxReads;
  await send({
    type: "session.inbox.delivery.changed",
    created: 264,
    data: { sessionID: "ses_unsub", inboxID: "in_unsub", delivery: "steer" },
  });
  assertEquals(inboxReads, readsBeforeUnsub);

  // 2b. Archive witness observes delivery.changed and bumps revision.
  const witness = host.core.retainArchiveWitness!("opcv2-ses_q", [
    "in_uncached",
  ]);
  resources().defer("release archive witness", () => witness.release());
  const beforeRev = publication.replay.revisions("opcv2-ses_q", [
    "in_uncached",
  ]).in_uncached;
  await send({
    type: "session.inbox.delivery.changed",
    created: 265,
    data: { sessionID: "ses_q", inboxID: "in_uncached", delivery: "steer" },
  });
  const afterRev = publication.replay.revisions("opcv2-ses_q", [
    "in_uncached",
  ]).in_uncached;
  assert(afterRev > beforeRev);
  witness.release();

  // 3. Subscribe and load page -> #page registers context order & caches in_page.
  host.core.subscriptions("opcv2-ses_q", 1);
  resources().defer(
    "release transcript sub",
    () => host.core.subscriptions("opcv2-ses_q", 0),
  );
  const page = await host.core.listMessages("opcv2-ses_q", {});
  const pageInbox = page.items.find((m) => m.id === "in_page");
  assert(pageInbox && pageInbox.role === "user");
  const originalOrder = pageInbox.sourceOrder;
  assert(typeof originalOrder === "number");

  // Delivery change on cached page item updates without extra inbox read and preserves sourceOrder.
  const readsAfterPage = inboxReads;
  ops.length = 0;
  await send({
    type: "session.inbox.delivery.changed",
    created: 270,
    data: { sessionID: "ses_q", inboxID: "in_page", delivery: "steer" },
  });
  const updatedPageOp = ops.find((entry) =>
    (entry.op as { op?: string; message?: { id?: string } }).op ===
      "message.upsert" &&
    (entry.op as { message?: { id?: string } }).message?.id === "in_page"
  );
  assert(updatedPageOp);
  const updatedPageMsg = (updatedPageOp.op as {
    message: { sourceOrder?: number; inbox?: { delivery?: string } };
  }).message;
  assertEquals(updatedPageMsg.inbox?.delivery, "steer");
  assertEquals(updatedPageMsg.sourceOrder, originalOrder);
  assertEquals(inboxReads, readsAfterPage);

  // Delivery change on live-enqueued item hits cache with zero extra inbox reads.
  await send({
    type: "session.inbox.enqueued",
    created: 275,
    data: {
      sessionID: "ses_q",
      inboxID: "in_live2",
      item: {
        id: "in_live2",
        type: "user",
        delivery: "queue",
        payload: { text: "Cached live" },
      },
    },
  });
  const readsBeforeLiveChange = inboxReads;
  ops.length = 0;
  await send({
    type: "session.inbox.delivery.changed",
    created: 280,
    data: { sessionID: "ses_q", inboxID: "in_live2", delivery: "steer" },
  });
  assertEquals(inboxReads, readsBeforeLiveChange);
  const updatedLiveOp = ops.find((entry) =>
    (entry.op as { op?: string; message?: { id?: string } }).op ===
      "message.upsert" &&
    (entry.op as { message?: { id?: string } }).message?.id === "in_live2"
  );
  assert(updatedLiveOp);
  assertEquals(
    (updatedLiveOp.op as { message: { inbox?: { delivery?: string } } }).message
      .inbox?.delivery,
    "steer",
  );

  // Cache miss on subscribed session triggers #refreshInboxItem and upserts.
  inboxItems = [
    ...inboxItems,
    {
      id: "in_miss",
      type: "compaction",
      delivery: "steer",
      payload: {},
      time: { created: 285 },
    },
  ];
  ops.length = 0;
  await send({
    type: "session.inbox.delivery.changed",
    created: 290,
    data: { sessionID: "ses_q", inboxID: "in_miss", delivery: "steer" },
  });
  await waitFor(
    () =>
      ops.find((entry) =>
        (entry.op as { op?: string; message?: { id?: string } }).op ===
          "message.upsert" &&
        (entry.op as { message?: { id?: string } }).message?.id === "in_miss"
      ),
    (entry) => !!entry,
  );
  assert(inboxReads > readsBeforeLiveChange);

  // Inert synthetic enqueue (fork notice) never sets native-admission.
  const readsBeforeInert = inboxReads;
  await send({
    type: "session.inbox.enqueued",
    created: 295,
    data: {
      sessionID: "ses_q",
      inboxID: "in_fork_notice",
      item: {
        id: "in_fork_notice",
        type: "synthetic",
        delivery: "steer",
        payload: { metadata: { source: "fork" }, text: "Forked" },
      },
    },
  });
  assertEquals(rows.get("opcv2-ses_q")?.activity?.completion, undefined);
  assertEquals(inboxReads, readsBeforeInert);
  active = false;
  outcome = "interrupted";
  idle = 100;
  busy = 250;
});

test("V2 #reviewActivity clears stale native-admission on idle transition and preserves mid-review fresh admissions", async () => {
  const root = await tempDir("v2-review-activity-");
  const rows = new Map<string, NativeMetadata>();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let pressure: EventDispatchPressure | undefined;
  let active = true;
  let reviewPolledInactive = false;
  let holdReviewGet: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const enteredReviewGet = Promise.withResolvers<void>();
  let holdWait: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let waits = 0;
  function push(event: V2Event) {
    assert(controller);
    controller.enqueue(
      new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`),
    );
  }
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.5.1", pid: 42 });
      }
      if (path === "/api/debug/location") {
        return Response.json([{ directory: "/repo" }]);
      }
      if (path === "/api/session/active") {
        if (!active) reviewPolledInactive = true;
        return Response.json({ data: active ? { ses_r: {} } : {} });
      }
      if (path === "/api/project") return Response.json([]);
      if (path === "/api/experimental/session/ses_r/wait") {
        waits++;
        if (holdWait) await holdWait.promise;
        return new Response(null, { status: 204 });
      }
      if (
        path === "/api/experimental/job" || path === "/api/shell" ||
        path === "/api/permission/request" || path === "/api/form" ||
        path.endsWith("/inbox")
      ) return Response.json({ data: [] });
      if (path === "/api/session/ses_r") {
        if (holdReviewGet && reviewPolledInactive) {
          enteredReviewGet?.resolve();
          await holdReviewGet.promise;
        }
        return Response.json({
          data: {
            id: "ses_r",
            projectID: "p",
            location: { directory: "/repo" },
            title: "Review",
            outcome: "interrupted",
            time: { created: 1, updated: 100, busy: 50, idle: 100 },
          },
        });
      }
      if (path.endsWith("/message")) {
        return Response.json({ data: [], cursor: {} });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream({
            start(stream) {
              controller = stream;
              push({ type: "server.connected", data: {} });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  resources().defer("review-activity server", () => server.shutdown());

  const serviceFile = root + "/service.json";
  const settings = cfg();
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.5.1",
      pid: 42,
    }),
  );
  const host = hostedFixture(
    registration,
    {
      serviceFile,
      harness: settings.harness,
      messages: settings.messages,
      activityReviewMs: 25,
    },
    {},
    testPublication(settings.messages),
    undefined,
    undefined,
    undefined,
    (value) => {
      pressure = value;
    },
  );
  resources().defer("review-activity host", () => host.core.stop());

  await host.core.start({
    retainedSessions: ["opcv2-ses_r"],
    connection() {},
    indexReset() {},
    indexRemove() {},
    content() {},
    invalidate() {},
    bootstrapComplete() {},
    indexUpsert(row) {
      rows.set(row.id, row);
    },
  });

  const send = async (event: V2Event) => {
    const handled = pressure?.handled ?? 0;
    push(event);
    await waitFor(() => pressure?.handled ?? 0, (n) => n > handled);
  };

  await waitFor(() => rows.get("opcv2-ses_r"), (row) => row?.status === "busy");

  // Trigger a mid-review fresh admission while #reviewActivity is suspended on session.get.
  holdWait = Promise.withResolvers<void>();
  resources().defer("release wait", () => holdWait?.resolve());
  holdReviewGet = Promise.withResolvers<void>();
  resources().defer("release review get", () => holdReviewGet?.resolve());

  // Session becomes inactive on server without emitting execution.ended -> #reviewActivity detects it.
  active = false;
  await enteredReviewGet.promise;

  // Fresh admission arrives mid-review: its completion entry must NOT be wiped by #reviewActivity.
  await send({
    type: "session.inbox.enqueued",
    created: 110,
    data: {
      sessionID: "ses_r",
      inboxID: "in_mid",
      item: {
        id: "in_mid",
        type: "user",
        delivery: "steer",
        payload: { text: "Mid-review" },
      },
    },
  });
  holdReviewGet.resolve();
  holdReviewGet = undefined;

  // After #reviewActivity finishes, the fresh admission stays intact and #confirmCompletion runs /wait.
  await waitFor(() => waits, (n) => n >= 1);
  assertEquals(
    rows.get("opcv2-ses_r")?.activity?.completion?.continuation?.includes(
      "native-admission",
    ),
    true,
  );

  // Releasing /wait settles the fresh admission cleanly to idle.
  holdWait.resolve();
  holdWait = undefined;
  await waitFor(
    () => rows.get("opcv2-ses_r"),
    (row) =>
      row?.status === "idle" &&
      !row.activity?.completion?.continuation?.length &&
      !row.activity?.completion?.pending?.length,
  );
});
