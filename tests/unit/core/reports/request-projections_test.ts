// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionFact, SessionID } from "@otk/contract";
import type { ContentOp } from "@otk/protocol";
import { IndexStore } from "../../../../core/index/store.ts";
import {
  createReportBridge,
  type ReportBridgeOptions,
} from "../../../../core/reports/bridge.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";

function requestProjections(
  index?: IndexStore,
  readSession?: (id: SessionID, signal: AbortSignal) => Promise<SessionFact>,
  initialMembers = ["permissions.list", "questions.list", "forms.list"],
) {
  const operations: ContentOp[] = [];
  const recipients: string[][] = [];
  const diagnostics: Parameters<ReportBridgeOptions["diagnostic"]>[0][] = [];
  let members = initialMembers;
  const publication = new TranscriptPublication({
    replayops: 30,
    replaybytes: 30000,
  });
  publication.bind(function collect(session, operation) {
    operations.push(operation);
    recipients.push([session, ...index?.ancestors(session) ?? []]);
  });
  const bridge = createReportBridge({
    publication,
    now: () => 0,
    startGeneration: () => 1,
    diagnostic: (value) => diagnostics.push(value),
    readSession,
    declaredMembers: () => members,
    sink: {
      index,
      connection() {},
      indexReset() {},
      indexUpsert: (row) => index?.upsertMetadata(row),
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
    },
  });
  const { stream } = bridge.open({});
  const session = "tstv1-child" as SessionID;
  function declare(names: string[], ports = members) {
    members = ports;
    bridge.status({ capabilities: names });
  }
  return {
    bridge,
    stream,
    session,
    operations,
    recipients,
    diagnostics,
    declare,
  };
}

Deno.test("only declared request kinds start with unknown coverage", function testInitialCoverage() {
  const index = new IndexStore();
  const { bridge, stream, session } = requestProjections(index, undefined, [
    "permissions.list",
  ]);
  bridge.sessions({
    stream,
    upsert: [{ id: session, activityAuthority: "current" }],
  });
  bridge.requests({ stream, session });
  const row = index.getMetadata(session);
  assertEquals(row?.activityAuthority, "unknown");
  assertEquals(row?.activity?.permissions, { keys: [], fresh: false });
  assertEquals(row?.activity?.inputs, { keys: [], fresh: true });
  assertEquals(bridge.requestViews(session), []);
});

Deno.test("a normalized feed-only declaration accepts live facts and waits for completeness", function testFeedCoverage() {
  const index = new IndexStore();
  const { bridge, stream, session, declare } = requestProjections(
    index,
    undefined,
    [],
  );
  declare(["Forms.Feed"]);
  bridge.status({ state: "connected" });
  bridge.sessions({
    stream,
    upsert: [{ id: session, activityAuthority: "current" }],
  });
  bridge.requests({ stream, session, upsert: [{ kind: "form", id: "ask" }] });
  assertEquals(bridge.requestViews(session).map((op) => op.op), [
    "form.upsert",
  ]);
  assertEquals(index.getMetadata(session)?.activityAuthority, "unknown");
  assertEquals(index.getMetadata(session)?.activity?.inputs, {
    keys: ["ask"],
    fresh: false,
  });
  bridge.requests({
    stream,
    session,
    complete: { kind: "form", authority: "current", ids: ["ask"] },
  });
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
  assertEquals(index.getMetadata(session)?.activity?.inputs, {
    keys: ["ask"],
    fresh: true,
  });
});

Deno.test("one report diagnoses all of its undeclared request items once", function testUndeclaredReport() {
  const index = new IndexStore();
  const { bridge, stream, session, diagnostics, declare, operations } =
    requestProjections(index, undefined, []);
  // A status name alone is not an implemented G3 callable member.
  declare(["forms.list", "questions.list"]);
  bridge.sessions({
    stream,
    upsert: [{ id: session, activityAuthority: "current" }],
  });
  bridge.requests({
    stream,
    session,
    upsert: [{ kind: "form", id: "first" }, { kind: "form", id: "second" }],
    complete: { kind: "question", authority: "stale", ids: [] },
  });
  assertEquals(diagnostics, [{
    report: "requests",
    stream,
    session,
    message: "undeclared request kinds: form, question",
  }]);
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
  assertEquals(bridge.requestViews(session), []);
  assertEquals(operations, []);
});

Deno.test("request re-declaration resets changed kinds and preserves unchanged coverage and views", function testRequestDeclaration() {
  const index = new IndexStore();
  const { bridge, stream, session, declare, operations } = requestProjections(
    index,
    undefined,
    ["permissions.list"],
  );
  bridge.sessions({
    stream,
    upsert: [{ id: session, activityAuthority: "current" }],
  });
  bridge.requests({
    stream,
    session,
    upsert: [{ kind: "permission", id: "keep" }],
    complete: { kind: "permission", authority: "current", ids: ["keep"] },
  });
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");

  // A single implemented member declares the kind, even without a feed.
  declare(["permissions.list", "questions.list"], [
    "permissions.list",
    "questions.list",
  ]);
  assertEquals(index.getMetadata(session)?.activityAuthority, "unknown");
  assertEquals(index.getMetadata(session)?.activity?.inputs, {
    keys: [],
    fresh: false,
  });
  const { token } = bridge.markRequests({ session, kind: "question" });
  bridge.requests({
    stream,
    session,
    upsert: [{ kind: "question", id: "clear" }],
    complete: { kind: "question", authority: "current", ids: ["clear"] },
  });
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");

  // Changing how the kind is declared does not change its coverage.
  declare(["permissions.list", "questions.feed"], ["permissions.list"]);
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
  assertEquals(bridge.requestViews(session).map((op) => op.request.id), [
    "keep",
    "clear",
  ]);

  declare(["permissions.list"]);
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
  assertEquals(index.getMetadata(session)?.activity?.inputs, {
    keys: [],
    fresh: true,
  });
  assertEquals(index.getMetadata(session)?.activity?.permissions, {
    keys: ["keep"],
    fresh: true,
  });
  assertEquals(bridge.requestViews(session).map((op) => op.request.id), [
    "keep",
  ]);
  assertEquals(operations.at(-1), {
    op: "question.remove",
    sessionID: session,
    requestID: "clear",
  });

  declare(["permissions.list", "questions.feed", "questions.list"], [
    "permissions.list",
    "questions.list",
  ]);
  bridge.applyPulledRequests({
    session,
    token,
    items: [{ kind: "question", id: "clear" }],
  });
  assertEquals(index.getMetadata(session)?.activityAuthority, "unknown");
  assertEquals(bridge.requestViews(session).map((op) => op.request.id), [
    "keep",
  ]);
  const fresh = bridge.markRequests({ session, kind: "question" });
  bridge.applyPulledRequests({ session, token: fresh.token, items: [] });
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
});

Deno.test("settlement retires both form and question views of one native request", function testSettlement() {
  const { bridge, stream, session, operations } = requestProjections();
  bridge.requests({
    stream,
    session,
    upsert: [{ kind: "form", id: "compatible" }, {
      kind: "question",
      id: "compatible",
    }],
  });
  bridge.requests({ stream, session, remove: ["compatible"] });
  assertEquals(
    operations.map(function operationName(value) {
      return value.op;
    }),
    [
      "form.upsert",
      "question.upsert",
      "form.remove",
      "question.remove",
    ],
  );
});

Deno.test("keyed route acquisition reads a missing owner and grandparent but not an indexed parent", async function testKeyedAncestry() {
  const index = new IndexStore();
  const child = "tstv1-child" as SessionID;
  const parent = "tstv1-parent" as SessionID;
  const root = "tstv1-root" as SessionID;
  const reads: SessionID[] = [];
  const complete = Promise.withResolvers<void>();
  const stop = index.observeTopology(function onRoute(id) {
    if (id === root) complete.resolve();
  });
  const { bridge, stream, recipients } = requestProjections(
    index,
    function read(id) {
      reads.push(id);
      return Promise.resolve({
        id,
        parentID: id === child ? parent : undefined,
        workspace: { kind: "directory", path: "/fixture" },
      });
    },
  );
  bridge.sessions({ stream, upsert: [{ id: parent, parentID: root }] });
  bridge.requests({
    stream,
    session: child,
    upsert: [{ kind: "permission", id: "per_route" }, {
      kind: "question",
      id: "frm_route",
    }],
  });
  await complete.promise;
  stop();
  assertEquals(reads, [child, root]);
  assertEquals(recipients.at(-1), [child, parent, root]);
  assertEquals(index.getMetadata(root)?.attention.childPermissions, 1);
  assertEquals(index.getMetadata(root)?.attention.childQuestions, 1);
  assertEquals(
    bridge.requestViews(root).map(function admitted(op) {
      return op.request.id;
    }),
    ["per_route", "frm_route"],
  );
});

Deno.test("permission pulls and completeness never retire a question or form", function testKindCuts() {
  const index = new IndexStore();
  const { bridge, stream, session } = requestProjections(index);
  bridge.sessions({
    stream,
    upsert: [{ id: session, activityAuthority: "current" }],
  });
  bridge.requests({
    stream,
    session,
    upsert: [
      { id: "ask", kind: "permission" },
      { id: "shared", kind: "question" },
      { id: "shared", kind: "form" },
    ],
  });
  const { token } = bridge.markRequests({ session, kind: "permission" });
  bridge.applyPulledRequests({ session, token, items: [] });
  assertEquals(
    bridge.requestViews(session).map(function view(op) {
      return op.op;
    }),
    ["question.upsert", "form.upsert"],
  );
  assertEquals(index.getMetadata(session)?.activityAuthority, "unknown");
  assertEquals(index.getMetadata(session)?.attention.questions, 1);
  bridge.requests({
    stream,
    session,
    complete: { kind: "question", authority: "current", ids: [] },
  });
  assertEquals(
    bridge.requestViews(session).map(function view(op) {
      return op.op;
    }),
    ["form.upsert"],
  );
});

Deno.test("a live native settlement fences both request views from a stale pull", function testRemovalCut() {
  const { bridge, stream, session, operations } = requestProjections();
  const { token } = bridge.markRequests({ session });
  bridge.requests({ stream, session, remove: ["compatible"] });
  bridge.applyPulledRequests({
    token,
    session,
    items: [{ kind: "form", id: "compatible" }, {
      kind: "question",
      id: "compatible",
    }],
  });
  assertEquals(operations, []);
});

Deno.test("pending requests wait for an admitted asking row, then reach its ancestors", function testLateAdmission() {
  const index = new IndexStore();
  const { bridge, stream, session, recipients } = requestProjections(index);
  const parent = "tstv1-parent" as SessionID;
  bridge.sessions({ stream, upsert: [{ id: parent }] });
  bridge.requests({
    stream,
    session,
    upsert: [{ kind: "permission", id: "per_early" }],
  });
  assertEquals(recipients, []);
  bridge.sessions({ stream, upsert: [{ id: session, parentID: parent }] });
  assertEquals(recipients, [[session, parent]]);
});

Deno.test("both pending views wait for the keyed owner location, then fan out and list from their ancestor", async function testMissingLocation() {
  const index = new IndexStore();
  const root = "tstv1-root" as SessionID;
  const release = Promise.withResolvers<SessionFact>();
  const admitted = Promise.withResolvers<void>();
  const reads: string[] = [];
  const { bridge, stream, session, operations, recipients } =
    requestProjections(index, function read(id) {
      reads.push(id);
      return release.promise;
    });
  const stop = index.observeTopology(function admittedOwner(id) {
    if (id === session) admitted.resolve();
  });
  try {
    bridge.sessions({
      stream,
      upsert: [{
        id: root,
        workspace: { kind: "directory", path: "/fixture" },
      }],
    });
    bridge.requests({
      stream,
      session,
      upsert: [{ kind: "permission", id: "per_route" }, {
        kind: "question",
        id: "frm_route",
      }],
    });
    assertEquals(recipients, []);
    release.resolve({
      id: session,
      parentID: root,
      workspace: { kind: "directory", path: "/fixture" },
    });
    await admitted.promise;
    assertEquals(recipients, [[session, root], [session, root]]);
    assertEquals(
      operations.map(function kind(op) {
        return op.op;
      }),
      ["permission.upsert", "question.upsert"],
    );
    assertEquals(index.getMetadata(root)?.attention.childPermissions, 1);
    assertEquals(index.getMetadata(root)?.attention.childQuestions, 1);
    assertEquals(
      bridge.requestViews(root).filter(function permissions(op) {
        return op.op === "permission.upsert";
      }).map(function id(op) {
        return op.request.id;
      }),
      ["per_route"],
    );
    assertEquals(
      bridge.requestViews(root).filter(function questions(op) {
        return op.op === "question.upsert";
      }).map(function id(op) {
        return op.request.id;
      }),
      ["frm_route"],
    );
    assertEquals(reads, [session]);
  } finally {
    stop();
  }
});

Deno.test("retained descendant requests reach a new recipient when an admitted ancestor moves", function testReparent() {
  const index = new IndexStore();
  const { bridge, stream, session, recipients } = requestProjections(index);
  const parent = "tstv1-parent" as SessionID;
  const oldRoot = "tstv1-old" as SessionID;
  const newRoot = "tstv1-new" as SessionID;
  bridge.sessions({
    stream,
    upsert: [
      { id: oldRoot },
      { id: newRoot },
      { id: parent, parentID: oldRoot },
      { id: session, parentID: parent },
    ],
  });
  bridge.requests({
    stream,
    session,
    upsert: [{ kind: "permission", id: "route" }, {
      kind: "form",
      id: "compatible",
    }, { kind: "question", id: "compatible" }],
  });
  assertEquals(recipients, Array(3).fill([session, parent, oldRoot]));
  bridge.sessions({ stream, upsert: [{ id: parent, parentID: newRoot }] });
  assertEquals(recipients.slice(3), Array(3).fill([session, parent, newRoot]));
  assertEquals(index.getMetadata(oldRoot)?.attention.childQuestions, 0);
  assertEquals(index.getMetadata(newRoot)?.attention.childQuestions, 1);
  assertEquals(
    bridge.requestViews(oldRoot).filter(function permission(op) {
      return op.op === "permission.upsert";
    }),
    [],
  );
  assertEquals(
    bridge.requestViews(oldRoot).filter(function question(op) {
      return op.op === "question.upsert";
    }),
    [],
  );
});
