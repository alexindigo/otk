// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { SessionFact, SessionID } from "@otk/contract";
import type { ContentOp } from "@otk/protocol";
import { RequestAttention } from "../../../../core/features/request-attention.ts";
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
  assertEquals(row?.activityAuthority, "current");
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
    upsert: [{ id: session, workspace, activityAuthority: "current" }],
  });
  bridge.requests({ stream, session, upsert: [{ kind: "form", id: "ask" }] });
  assertEquals(bridge.requestViews(session).map((op) => op.op), [
    "form.upsert",
  ]);
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
  assertEquals(index.getMetadata(session)?.activity?.inputs, {
    keys: ["ask"],
    fresh: true,
  });
  assertEquals(index.getMetadata(session)?.activity?.forms, {
    keys: ["ask"],
    fresh: true,
  });
  assertEquals(bridge.requestsCovered(session, "form"), false);
  bridge.requests({
    stream,
    session,
    complete: { kind: "form", authority: "current", ids: ["ask"] },
  });
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
  assertEquals(bridge.requestsCovered(session, "form"), true);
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
    upsert: [{ id: session, workspace, activityAuthority: "current" }],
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
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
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
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
  assertEquals(bridge.requestViews(session).map((op) => op.request.id), [
    "keep",
  ]);
  const fresh = bridge.markRequests({ session, kind: "question" });
  bridge.applyPulledRequests({ session, token: fresh.token, items: [] });
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
});

const workspace = { kind: "directory", path: "/fixture" } as const;

Deno.test("activity upserts preserve fresh request evidence without promoting authority", function testActivityRequestEvidence() {
  const index = new IndexStore();
  const { bridge, stream, session } = requestProjections(index);
  bridge.sessions({
    stream,
    upsert: [{ id: session, workspace, activityAuthority: "stale" }],
  });
  bridge.requests({
    stream,
    session,
    upsert: [{ kind: "question", id: "ask" }, {
      kind: "permission",
      id: "approve",
    }],
    complete: { authority: "current", ids: ["ask", "approve"] },
  });
  const expected = {
    inputs: { keys: ["ask"], fresh: true },
    questions: { keys: ["ask"], fresh: true },
    forms: { keys: [], fresh: true },
    permissions: { keys: ["approve"], fresh: true },
  };
  assertEquals(index.getMetadata(session)?.activity, expected);

  bridge.sessions({
    stream,
    activity: [{
      session,
      state: "busy",
      inputs: { keys: [], fresh: false },
      permissions: { keys: [], fresh: false },
    }],
  });
  const row = index.getMetadata(session);
  assertEquals(row?.status, "busy");
  assertEquals(row?.activity, expected);
  assertEquals(row?.activityAuthority, "stale");
});
Deno.test("an admitted owner without a directory is read once and the raw form waits for it", async function testAdmittedMissingLocation() {
  const index = new IndexStore();
  const reads: string[] = [];
  const read = Promise.withResolvers<SessionFact>();
  const { bridge, stream, session, operations } = requestProjections(
    index,
    function keyed(id) {
      reads.push(id);
      return read.promise;
    },
  );
  bridge.sessions({ stream, upsert: [{ id: session, title: "Owner" }] });
  bridge.requests({
    stream,
    session,
    upsert: [{ id: "form", kind: "form" }, {
      id: "permission",
      kind: "permission",
    }],
  });
  assertEquals(operations, []);
  assertEquals(bridge.requestViews(session), []);
  await Promise.resolve();
  assertEquals(reads, [session]);
  const ready = Promise.withResolvers<void>();
  const stop = index.observe(function found(row) {
    if (row.id === session && row.directory === workspace.path) ready.resolve();
  });
  try {
    read.resolve({ id: session, title: "Owner", workspace });
    await ready.promise;
    assertEquals(operations.length, 2);
    const form = operations[0];
    assert(form.op === "form.upsert");
    assertEquals(form.request.directory, workspace.path);
    assertEquals(bridge.requestViews(session)[0], form);
    assertEquals(reads, [session]);
  } finally {
    stop();
  }
});

Deno.test("incomplete inventory counts stale requests without fresh supervision keys", function testFullAttention() {
  const index = new IndexStore();
  const { bridge, stream, session } = requestProjections(index);
  const parent = "tstv1-parent" as SessionID;
  const root = "tstv1-root" as SessionID;
  const other = "tstv1-other" as SessionID;
  bridge.sessions({
    stream,
    upsert: [
      { id: session, workspace, parentID: parent },
      { id: parent, workspace, parentID: root },
      { id: root, workspace },
      { id: other, workspace, activityAuthority: "current" },
    ],
  });
  assertEquals(index.getMetadata(other)?.activityAuthority, "current");
  bridge.requests({
    stream,
    session,
    upsert: [{ kind: "permission", id: "permission" }, {
      kind: "form",
      id: "form",
      fresh: false,
    }],
  });
  bridge.requests({
    stream,
    session,
    complete: { kind: "permission", ids: ["permission"], authority: "current" },
  });
  assertEquals(index.getMetadata(session)?.attention, {
    permissions: 1,
    questions: 1,
    childPermissions: 0,
    childQuestions: 0,
  });
  assertEquals(index.getMetadata(session)?.activity?.permissions?.keys, [
    "permission",
  ]);
  assertEquals(index.getMetadata(session)?.activity?.inputs?.keys, []);
  for (const id of [parent, root]) {
    assertEquals(index.getMetadata(id)?.attention, {
      permissions: 0,
      questions: 0,
      childPermissions: 1,
      childQuestions: 1,
    });
    assertEquals(index.getMetadata(id)?.activityAuthority, "unknown");
  }
  assertEquals(index.getMetadata(other)?.attention, {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  });
});

Deno.test("pending deltas do not look up unrelated ancestry", function testIncrementalAttention() {
  const index = new IndexStore();
  const ancestry = index.ancestors.bind(index);
  let lookups = 0;
  index.ancestors = function counted(id) {
    lookups++;
    return ancestry(id);
  };
  const count = new RequestAttention.Reported(index);
  const direct = {
    permissions: ["permission"],
    questions: [],
    forms: [],
    permissionsFresh: true,
    questionsFresh: false,
    formsFresh: false,
  };
  const fresh = {
    permissions: [],
    questions: [],
    forms: [],
    permissionsFresh: true,
    questionsFresh: true,
    formsFresh: true,
  };
  const row = {
    title: "Session",
    directory: "/fixture",
    projectID: "p",
    timeCreated: 0,
    timeUpdated: 0,
    status: "idle" as const,
    archived: false,
    activityAuthority: "current" as const,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  index.upsertMetadata({ ...row, id: "root" });
  index.upsertMetadata({ ...row, id: "other" });
  index.upsertMetadata({ ...row, id: "child", parentID: "root" });
  for (let i = 0; i < 1000; i++) {
    const id = `unrelated-${i}`;
    index.upsertMetadata({ ...row, id });
    count.update(id, direct);
  }
  lookups = 0;
  count.update("child", direct);
  assertEquals(index.getMetadata("root")?.attention.childPermissions, 1);
  assertEquals(index.getMetadata("root")?.activityAuthority, "current");
  assertEquals(index.getMetadata("child")?.activity?.permissions?.keys, [
    "permission",
  ]);
  assertEquals(index.getMetadata("child")?.activity?.inputs?.keys, []);
  assert(lookups < 10, `Changed paths only, got ${lookups} lookups`);
  index.upsertMetadata({ ...index.getMetadata("child")!, parentID: "other" });
  count.update("child", direct);
  assertEquals(index.getMetadata("root")?.attention.childPermissions, 0);
  assertEquals(index.getMetadata("other")?.attention.childPermissions, 1);
  count.update("child", fresh);
  assertEquals(index.getMetadata("other")?.attention.childPermissions, 0);
  assertEquals(index.getMetadata("other")?.activityAuthority, "current");
});

Deno.test("attention follows an external attachment and detachment", function testAttachDetach() {
  const index = new IndexStore();
  const { bridge, stream, session } = requestProjections(index);
  const parent = "tstv1-parent" as SessionID;
  bridge.sessions({
    stream,
    upsert: [{ id: session, workspace }, { id: parent, workspace }],
  });
  bridge.requests({
    stream,
    session,
    upsert: [{ kind: "permission", id: "per_topology" }],
  });
  assertEquals(index.getMetadata(session)?.attention.permissions, 1);
  index.upsertMetadata({ ...index.getMetadata(session)!, parentID: parent });
  assertEquals(index.getMetadata(parent)?.attention.childPermissions, 1);
  index.upsertMetadata({ ...index.getMetadata(session)!, parentID: undefined });
  assertEquals(index.getMetadata(parent)?.attention.childPermissions, 0);
  assertEquals(index.getMetadata(session)?.attention.permissions, 1);
});

Deno.test("an inventory begun before live permission and form arrivals cannot erase them", function testLiveArrivalDuringPull() {
  const index = new IndexStore();
  const { bridge, stream, session } = requestProjections(index);
  bridge.sessions({ stream, upsert: [{ id: session, workspace }] });
  const { token } = bridge.markRequests({ session });
  bridge.requests({
    stream,
    session,
    upsert: [
      { kind: "permission", id: "per_new" },
      { kind: "form", id: "frm_new", fresh: true },
    ],
  });
  bridge.applyPulledRequests({ session, token, items: [] });
  const rows = bridge.requestViews(session);
  assertEquals(
    rows.flatMap(function permission(op) {
      return op.op === "permission.upsert" ? [op.request.id] : [];
    }),
    ["per_new"],
  );
  assertEquals(
    rows.flatMap(function form(op) {
      return op.op === "form.upsert"
        ? [[op.request.id, op.request.fresh !== false]]
        : [];
    }),
    [["frm_new", true]],
  );
  assertEquals(index.getMetadata(session)?.attention.permissions, 1);
  assertEquals(index.getMetadata(session)?.attention.questions, 1);
});

Deno.test("form reports preserve freshness and presentation and can remove only the question view", function testFormView() {
  const { bridge, stream, session, operations } = requestProjections();
  bridge.requests({
    stream,
    session,
    upsert: [
      {
        id: "shared",
        kind: "form",
        directory: "/fixture",
        fresh: false,
        presentation: "question",
        questionID: "question",
      },
      { id: "shared", kind: "question" },
    ],
  });
  bridge.requests({ stream, session, remove: ["shared"], view: "question" });
  assertEquals(
    operations.map(function operation(op) {
      return op.op;
    }),
    ["form.upsert", "question.upsert", "question.remove"],
  );
  const row = bridge.requestViews(session)[0];
  assert(row?.op === "form.upsert");
  assertEquals([
    row.request.fresh,
    row.request.presentation,
    row.request.questionID,
  ], [false, "question", "question"]);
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
  const { bridge, stream, operations, recipients } = requestProjections(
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
  for (const kind of ["permission.upsert", "question.upsert"] as const) {
    const last = operations.findLastIndex(function wasPublished(op) {
      return op.op === kind;
    });
    assertEquals(recipients[last], [child, parent, root]);
  }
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
    upsert: [{ id: session, workspace, activityAuthority: "current" }],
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
  assertEquals(index.getMetadata(session)?.activityAuthority, "current");
  assertEquals(index.getMetadata(session)?.attention.questions, 2);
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
  bridge.sessions({
    stream,
    upsert: [{ id: session, workspace, parentID: parent }],
  });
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
      { id: session, workspace, parentID: parent },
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
  assertEquals(index.getMetadata(newRoot)?.attention.childQuestions, 2);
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
