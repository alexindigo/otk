// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
} from "@std/assert";
import type {
  AssistantMessage,
  ContextMessage,
  Message,
  UserMessage,
} from "@otk/protocol";
import { pendingMessage } from "../pending-send.ts";
import {
  createTranscriptProjection,
  insertOrderedKey,
  isInTurnActivityRecord,
  isQueuedInboxMessage,
  isSameTurnContinuationContext,
  partitionReplyRuns,
  replyKey,
  replyRunFactsForSlice,
  shouldDemoteProvisional,
  shouldPreserveFailedRunStatus,
} from "../transcript-projection.ts";
import { createTranscript } from "../transcript.ts";
import { SidecarConnection } from "../connection.ts";
import { createEntityStateStore } from "../entity-state.ts";
import type { EntityState } from "@otk/protocol";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";

const step = (id: string, turn = "prompt", created = 1): AssistantMessage => ({
  id,
  sessionID: "tstv1-s",
  role: "assistant",
  replyTo: turn,
  model: { provider: "test", model: "test" },
  agent: "build",
  tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  cost: 0,
  interrupted: false,
  time: { created, completed: created + 1 },
  parts: [{ id: `part-${id}`, kind: "text", synthetic: false, blocks: [] }],
});

Deno.test("run observations follow the causal turn across live events and acquired history", () => {
  const p = createTranscriptProjection();
  const broken = {
    ...step("step-a"),
    error: { kind: "provider", message: "Step failed" },
    runStatus: { turnID: "prompt", state: "running", at: 1 },
  } as const;
  const attempt = {
    id: "retry",
    sessionID: broken.sessionID,
    role: "context",
    time: { created: 3 },
    parts: [{
      id: "retry-part",
      kind: "external",
      name: "retry-evidence",
      runAttempt: { number: 1, cause: "Step failed" },
    }],
    runStatus: {
      turnID: "prompt",
      state: "retrying",
      at: 3,
      attempt: 2,
      cause: "Step failed",
    },
  } satisfies Message;
  const recovered = {
    ...step("step-b", "prompt", 5),
    runStatus: { turnID: "prompt", state: "done", at: 6 },
  } satisfies Message;
  p.reset([broken, step("other", "another")]);
  const unrelated = p.entry("other");
  assertEquals(p.entry(broken.id)?.runStatus?.state, "running");
  p.apply({ op: "message.upsert", message: attempt });
  assertEquals(p.entry(broken.id)?.runStatus, attempt.runStatus);
  assertEquals(p.entry(broken.id)?.retryEvidence, [{
    messageID: attempt.id,
    part: attempt.parts[0],
    number: 1,
    cause: "Step failed",
    scheduled: true,
  }]);
  assertEquals(p.entry(broken.id)?.messageIDs, [broken.id]);
  p.apply({ op: "message.upsert", message: recovered });
  assertEquals(p.entry(broken.id)?.runStatus, recovered.runStatus);
  assertEquals(p.entry(broken.id)?.retryEvidence?.length, 1);
  assertStrictEquals(p.entry("other"), unrelated);
  p.reset([attempt, recovered, broken]);
  assertEquals(p.entry(recovered.id)?.runStatus, recovered.runStatus);
  assertEquals(p.entry(recovered.id)?.retryEvidence?.[0].messageID, attempt.id);
  p.apply({ op: "message.remove", messageID: recovered.id });
  assertEquals(p.entry(broken.id)?.runStatus, attempt.runStatus);
  p.apply({ op: "message.remove", messageID: attempt.id });
  assertEquals(p.entry(broken.id)?.retryEvidence, []);
});

Deno.test("2.414: duplicate succeeded idle preserves failed run until new assistant work", () => {
  const failed: ContextMessage = {
    id: "failed",
    sessionID: "tstv1-s",
    role: "context",
    time: { created: 3000 },
    runStatus: {
      turnID: "prompt",
      state: "failed",
      at: 3000,
      cause: "ECONNRESET",
    },
    parts: [{ id: "failure", kind: "external", name: "idle" }],
  };
  const succeeded: ContextMessage = {
    ...failed,
    id: "succeeded",
    time: { created: 3075 },
    runStatus: { turnID: "prompt", state: "done", at: 3075 },
    parts: [{ id: "success", kind: "external", name: "idle" }],
  };
  for (const records of [[failed, succeeded], [succeeded, failed]]) {
    const p = createTranscriptProjection();
    p.reset([step("a", "prompt", 1000), ...records]);
    assertEquals(p.entry("a")?.runStatus, failed.runStatus);
    assertEquals(p.state.messagesByID.succeeded, succeeded);
    p.apply({
      op: "message.upsert",
      message: {
        ...succeeded,
        id: "later-idle",
        runStatus: {
          turnID: "prompt",
          state: "done",
          at: 6000,
        },
      },
    });
    assertEquals(p.entry("a")?.runStatus, failed.runStatus);
    p.apply({ op: "message.upsert", message: step("retry", "prompt", 5000) });
    assertEquals(p.entry("retry")?.runStatus?.state, "done");
    p.apply({ op: "message.remove", messageID: "retry" });
    assertEquals(p.entry("a")?.runStatus, failed.runStatus);
  }
});

Deno.test("2.414: shouldPreserveFailedRunStatus distinguishes duplicate settlement from real work and new turns", () => {
  const failed = {
    turnID: "prompt",
    state: "failed",
    at: 3,
    cause: "ECONNRESET",
  } as const;
  const done = { turnID: "prompt", state: "done", at: 6 } as const;
  assertEquals(shouldPreserveFailedRunStatus(failed, done), true);
  assertEquals(shouldPreserveFailedRunStatus(undefined, done), false);
  assertEquals(shouldPreserveFailedRunStatus(done, done), false);
  assertEquals(shouldPreserveFailedRunStatus(failed, failed), false);
  assertEquals(
    shouldPreserveFailedRunStatus(failed, { ...done, turnID: "new" }),
    false,
  );
  assertEquals(
    shouldPreserveFailedRunStatus(failed, done, [step("retry", "prompt", 5)]),
    false,
  );
  assertEquals(
    shouldPreserveFailedRunStatus(failed, done, [step("other", "other", 5)]),
    true,
  );
  assertEquals(
    shouldPreserveFailedRunStatus(failed, done, [step("later", "prompt", 7)]),
    true,
  );
  assertEquals(
    shouldPreserveFailedRunStatus(failed, done, [{
      ...step("continued"),
      time: { created: 1, lastOutput: 5 },
    }]),
    false,
  );
});

Deno.test("cold local input keeps FIFO order after native history arrives", () => {
  for (const replace of [false, true]) {
    const p = createTranscriptProjection();
    const bubble = (id: string, created: number) => ({
      ...pendingMessage(id, "tstv1-s", [{ kind: "text", text: id }]),
      time: { created },
    });
    const first = bubble("first", 10), second = bubble("second", 11);
    for (const message of [first, second]) {
      p.send({
        intent: { clientID: "restored", key: message.id },
        message,
        phase: "pending",
      });
    }
    const page = [
      { ...bubble("original", 1), sourceOrder: 1 },
      { ...step("reply", "original", 3), sourceOrder: 2 },
    ];
    if (replace) p.reset(page);
    else p.reconcile(page);
    assertEquals(p.state.messageIDs, ["original", "reply", "first", "second"]);
    assertEquals(p.state.replyIDs, [
      "original",
      "reply:original",
      "first",
      "second",
    ]);
    p.reconcile([{ ...first, sourceOrder: 3 }]);
    assertEquals(p.state.messagesByID.first.sourceOrder, 3);
    assertEquals(p.state.messageIDs, ["original", "reply", "first", "second"]);
  }
});

Deno.test("native inbox input follows history, so a waiting prompt never shows above one that started", () => {
  const p = createTranscriptProjection();
  const prompt = (id: string, created: number, inbox: boolean): Message => ({
    ...pendingMessage(id, "tstv2-s", [{ kind: "text", text: id }]),
    time: { created },
    ...(inbox ? { inbox: { delivery: "queue" as const } } : {}),
  });
  // Both were admitted to the native queue; "one" was promoted later, so its
  // history row is newer than "two"'s admission.
  p.reconcile([prompt("one", 10, true), prompt("two", 11, true)]);
  assertEquals(p.state.messageIDs, ["one", "two"]);
  p.reconcile([prompt("one", 20, false), step("reply", "one", 21)]);
  assertEquals(p.state.messageIDs, ["one", "reply", "two"]);
  p.reconcile([prompt("two", 30, false)]);
  assertEquals(p.state.messageIDs, ["one", "reply", "two"]);
});

Deno.test("an incomplete native header does not rekey an unresolved exact prompt into an activity group", () => {
  for (const read of ["live", "page", "reset"] as const) {
    const projection = createTranscriptProjection();
    const prompt = pendingMessage("prompt", "tstv1-s", [{
      kind: "text",
      text: "Preserve me",
    }]);
    projection.send({
      intent: { clientID: "outbox", key: "original" },
      message: prompt,
      phase: "pending",
    });
    const { id, sessionID, time } = prompt;
    const header: Message = { id, sessionID, time, role: "context", parts: [] };
    if (read === "live") {
      projection.apply({ op: "message.upsert", message: header });
    }
    if (read === "page") projection.reconcile([header]);
    if (read === "reset") projection.reset([header]);
    assertEquals(projection.state.records.keys, ["original"]);
    assertEquals(projection.entry(id)?.message.role, "user");
    assertEquals(projection.entry(id)?.send?.phase, "pending");
    projection.apply({ op: "message.upsert", message: prompt });
    assertEquals(projection.state.records.keys, ["original"]);
    assertEquals(projection.entry(id)?.send?.phase, "committed");
  }
});

Deno.test("reconcile keeps absent and equal rows while updating only changed bodies", () => {
  const p = createTranscriptProjection();
  const held = step("held", "old", 1);
  const equal = step("equal", "stable", 2);
  const edited = step("edited", "changed", 3);
  p.reset([held, equal, edited]);
  const old = p.entry(held.id);
  const stable = p.entry(equal.id);
  const changed = p.entry(edited.id);
  const revision = p.state.records.revisions["reply:stable"];
  const part = edited.parts[0];
  const updated: Message = {
    ...structuredClone(edited),
    cost: 2,
  };

  p.reconcile([
    { ...structuredClone(equal), model: { model: "test", provider: "test" } },
    updated,
    step("new", "new", 4),
  ]);
  assertEquals(p.state.messageIDs, ["held", "equal", "edited", "new"]);
  assertStrictEquals(p.state.messagesByID.held, held);
  assertStrictEquals(p.state.messagesByID.equal, equal);
  assertStrictEquals(p.entry(held.id), old);
  assertStrictEquals(p.entry(equal.id), stable);
  assertEquals(p.state.records.revisions["reply:stable"], revision);
  assertNotStrictEquals(p.entry(edited.id), changed);
  assertEquals(p.state.messagesByID.edited, updated);
  assertStrictEquals(p.state.messagesByID.edited.parts[0], part);

  p.reconcile([]);
  assertEquals(p.state.messageIDs, ["held", "equal", "edited", "new"]);
  p.reset([]);
  assertEquals(p.state.messageIDs, []);
  assertEquals(p.state.replyIDs, []);
});

Deno.test("reconcile only reacquires parked bodies present in the page", () => {
  const p = createTranscriptProjection();
  const held = step("held", "older", 1);
  const head = step("head", "newer", 3);
  p.reset([held, head]);
  p.park([held.id]);

  p.reconcile([structuredClone(head)]);
  assertEquals(p.state.messageIDs, [head.id]);
  assertStrictEquals(p.state.messagesByID.held, held);
  assertEquals(p.materialized(held.id), false);

  p.reconcile([{ ...held, cost: 1 }]);
  assertEquals(p.materialized(held.id), true);
  assertEquals(p.state.messageIDs, [held.id, head.id]);
  assertEquals((p.state.messagesByID.held as AssistantMessage).cost, 1);
});

Deno.test("reconcile body revisions are scoped to an epoch and invalidated by body writes", () => {
  const p = createTranscriptProjection();
  const body = step("body");
  const witness = {
    clock: { epoch: "first", seq: 0 },
    revisions: { body: 0 },
  };
  p.reconcile([body], witness);

  p.reconcile([{
    ...body,
    get parts(): never {
      throw new Error("equal revision must not read the page body");
    },
  }], witness);
  assertStrictEquals(p.state.messagesByID.body, body);

  p.apply({ op: "message.upsert", message: { ...body, cost: 1 } });
  assertEquals((p.state.messagesByID.body as AssistantMessage).cost, 1);
  p.reconcile([body], witness);
  assertEquals((p.state.messagesByID.body as AssistantMessage).cost, 0);
  p.reconcile([{ ...body, cost: 2 }], {
    ...witness,
    clock: { epoch: "restarted", seq: 0 },
  });
  assertEquals((p.state.messagesByID.body as AssistantMessage).cost, 2);
});

Deno.test("a reply to a newer real prompt proves the earlier prompt started", () => {
  const owner = createTranscriptProjection();
  owner.merge([
    {
      id: "first",
      sessionID: "tstv1-s",
      role: "user",
      time: { created: 1 },
      parts: [],
    },
    {
      id: "later",
      sessionID: "tstv1-s",
      role: "user",
      time: { created: 2 },
      parts: [],
    },
  ]);
  const started = (id: string) => Reflect.get(owner, "started").call(owner, id);
  assertEquals(started("first"), false);
  owner.merge([step("reply", "later", 3)]);
  assertEquals(started("first"), true);
  assertEquals(started("later"), true);
  assertEquals(started("missing"), false);
});

Deno.test("canonical transcript busy follows own work evidence even when the lamp stays blocked", () => {
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  });
  const value: EntityState = {
    kind: "session",
    id: "tstv1-s",
    state: "blocked",
    cause: "question",
    previous: "none",
    counts: { working: 0, blocked: 1, finished: 0, unseen: 0 },
    evidence: {
      work: true,
      nativeRun: true,
      permissions: 0,
      questions: 1,
      descendants: { working: 0, blocked: 0, finished: 0, unseen: 0 },
    },
  };
  const entities = createEntityStateStore({
    read: () => ({ "session:tstv1-s": value }),
  });
  const owner = createTranscript(
    { sidecarId: "server", sessionID: "tstv1-s" },
    () => connection,
    () => undefined,
    (read) => read(),
    undefined,
    undefined,
    entities,
  );
  try {
    assertEquals(
      owner.projection.busy(true),
      false,
      "positive work reached the canonical projection",
    );
    value.evidence!.work = false;
    delete value.evidence!.nativeRun;
    entities.observe(["session:tstv1-s"], "live");
    assertEquals(
      owner.projection.busy(false),
      false,
      "unchanged blocked state cannot retain old work",
    );
    value.evidence!.work = true;
    value.evidence!.nativeRun = true;
    entities.observe(["session:tstv1-s"], "live");
    assertEquals(owner.projection.busy(true), false);
    entities.stale(true);
    assertEquals(
      owner.projection.busy(false),
      false,
      "stale serving transport clears busy evidence",
    );
  } finally {
    owner.stop();
    entities.stop();
    connection.stop();
  }
});
Deno.test("canonical append revision ignores older pages, updates and replacement baselines", () => {
  const projection = createTranscriptProjection();
  projection.reset([step("middle", "prompt", 2)]);
  assertEquals(projection.state.appendRevision, 0);
  projection.merge([step("older", "prompt", 1)]);
  projection.apply({
    op: "message.upsert",
    message: step("middle", "prompt", 2),
  });
  assertEquals(projection.state.appendRevision, 0);
  projection.apply({
    op: "message.upsert",
    message: step("latest", "next", 3),
  });
  assertEquals(projection.state.appendRevision, 1);
  projection.reset([step("middle", "prompt", 2), step("latest", "next", 3)]);
  assertEquals(projection.state.appendRevision, 1);
  projection.reset([step("middle", "prompt", 2), step("newest", "next", 4)]);
  assertEquals(projection.state.appendRevision, 2);
});
Deno.test("first-message reorder uses its canonical clock, not the aggregate last clock", () => {
  const projection = createTranscriptProjection();
  const a = step("a", "prompt", 2), b = step("b", "prompt", 5);
  const control: Message = {
    id: "control",
    sessionID: a.sessionID,
    role: "context",
    time: { created: 3 },
    parts: [],
  };
  projection.reset([a, control, b]);
  const moved = { ...a, time: { created: 5, completed: 6 } };
  projection.apply({ op: "message.upsert", message: moved });
  const replacement = createTranscriptProjection();
  replacement.reset([moved, control, b]);
  assertEquals(projection.state.replyIDs, ["control", "reply:prompt"]);
  assertEquals(projection.state.replyIDs, replacement.state.replyIDs);
});
Deno.test("removing a causal prompt reorders only its dependent reply before subsequent insertions", () => {
  const projection = createTranscriptProjection();
  const prompt: Message = {
    id: "prompt",
    sessionID: "tstv1-s",
    role: "user",
    time: { created: 4 },
    parts: [],
  };
  const failure: Message = {
    id: "failure",
    sessionID: prompt.sessionID,
    role: "context",
    replyTo: prompt.id,
    time: { created: 2 },
    parts: [],
  };
  const control: Message = {
    id: "control",
    sessionID: prompt.sessionID,
    role: "context",
    time: { created: 3 },
    parts: [],
  };
  projection.reset([failure, control, prompt]);
  projection.apply({ op: "message.remove", messageID: prompt.id });
  assertEquals(projection.state.replyIDs, ["reply:prompt", "control"]);
  const next = { ...control, id: "next", time: { created: 2.5 } };
  projection.apply({ op: "message.upsert", message: next });
  const replacement = createTranscriptProjection();
  replacement.reset([failure, control, next]);
  assertEquals(projection.state.replyIDs, replacement.state.replyIDs);
});
Deno.test("causal replies follow their prompt even when queued source order follows the failure", () => {
  const projection = createTranscriptProjection();
  const control: Message = {
    id: "switch",
    sessionID: "tstv1-s",
    role: "context",
    sourceOrder: 1,
    time: { created: 1 },
    parts: [],
  };
  const failure: Message = {
    id: "failure",
    sessionID: "tstv1-s",
    role: "context",
    replyTo: "prompt",
    sourceOrder: 2,
    time: { created: 2 },
    parts: [],
  };
  const prompt: Message = {
    id: "prompt",
    sessionID: "tstv1-s",
    role: "user",
    sourceOrder: 3,
    time: { created: 3 },
    parts: [],
  };
  const other: Message = { ...control, id: "other-control", sourceOrder: 2.5 };
  for (
    const messages of [[control, failure, other, prompt], [
      prompt,
      failure,
      other,
      control,
    ]]
  ) {
    projection.reset(messages);
    assertEquals(projection.state.replyIDs, [
      "switch",
      "other-control",
      "prompt",
      "reply:prompt",
    ]);
  }
});
Deno.test("message clock refinement preserves terminal authority and body identity without reviving removals", () => {
  const projection = createTranscriptProjection();
  const message = {
    ...step("clock"),
    time: { created: 1, completed: 10, lastOutput: 10 },
  };
  projection.reset([message, step("unrelated", "other", 20)]);
  const unrelated = projection.state.messagesByID.unrelated;
  const parts = projection.state.messagesByID.clock.parts;
  projection.apply({ op: "message.clock", messageID: "clock", lastOutput: 8 });
  assertEquals(projection.state.messagesByID.clock.time, {
    created: 1,
    completed: 10,
    lastOutput: 8,
  });
  assertStrictEquals(projection.state.messagesByID.clock.parts, parts);
  assertStrictEquals(projection.state.messagesByID.unrelated, unrelated);
  projection.apply({ op: "message.remove", messageID: "clock" });
  projection.apply({ op: "message.clock", messageID: "clock", lastOutput: 9 });
  assertEquals(projection.state.messagesByID.clock, undefined);
});
Deno.test("transcript projection keeps logical reply identity across earlier pages and visits no history on part replacement", () => {
  const projection = createTranscriptProjection();
  const history = Array.from(
    { length: 1525 },
    (_, i) => step(`m-${i}`, `u-${i}`, i),
  );
  projection.reset(history);
  const unchanged = projection.state.repliesByID["reply:u-1"];
  const ids = projection.state.messageIDs;
  // Accessing a historical record is observable: ordinary part work must stay keyed.
  let visits = 0;
  const original = projection.state.messagesByID["m-1"];
  Object.defineProperty(projection.state.messagesByID, "m-1", {
    configurable: true,
    get() {
      visits++;
      return original;
    },
  });
  projection.apply({
    op: "part.upsert",
    messageID: "m-1524",
    part: {
      id: "part-m-1524",
      kind: "text",
      synthetic: false,
      blocks: [{ b: "paragraph", inline: [{ i: "text", text: "changed" }] }],
    },
  });
  assertEquals(visits, 0);
  assertStrictEquals(projection.state.messageIDs, ids);
  assertStrictEquals(projection.state.repliesByID["reply:u-1"], unchanged);
  projection.apply({
    op: "message.upsert",
    message: { ...history[1524], cost: 5, parts: [] },
  });
  assertEquals(
    visits,
    0,
    "a usage-only header cannot reconstruct historical queue membership",
  );
  projection.merge([step("earlier", "u-1524", -1)]);
  const reply = projection.state.repliesByID["reply:u-1524"];
  assertEquals(reply.key, "reply:u-1524");
  assertEquals(reply.firstID, "earlier");
  assertEquals(reply.lastID, "m-1524");
  assertEquals(reply.message.parts.map((part) => part.id), [
    "part-earlier",
    "part-m-1524",
  ]);
});
Deno.test("transcript queue changes only on structural/header/status changes and completed replies reject unfinished headers", () => {
  const p = createTranscriptProjection();
  const user = (id: string, created: number): Message => ({
    id,
    sessionID: "tstv1-s",
    role: "user",
    time: { created },
    parts: [],
  });
  p.reset([
    user("prompt", 0),
    { ...step("a"), time: { created: 1 } },
    user("queued", 2),
  ]);
  p.busy(true);
  assertEquals([...p.state.queuedIDs], ["queued"]);
  const queue = p.state.queuedIDs;
  p.apply({
    op: "part.upsert",
    messageID: "a",
    part: { id: "part-a", kind: "text", synthetic: false, blocks: [] },
  });
  assertStrictEquals(p.state.queuedIDs, queue);
  p.apply({ op: "message.upsert", message: step("a") });
  const final = p.state.messagesByID.a;
  p.apply({
    op: "message.upsert",
    message: { ...step("a"), time: { created: 1 } },
  });
  assertStrictEquals(p.state.messagesByID.a, final);
  p.busy(false);
  assertEquals([...p.state.queuedIDs], []);
  p.reset([]);
  assertEquals(p.state.messageIDs, []);
  assertEquals(p.state.replyIDs, []);
});

Deno.test("a changed segment in a giant reply borrows historical segments without reading their message records", () => {
  const p = createTranscriptProjection();
  p.reset(
    Array.from({ length: 102 }, (_, i) => step(`step-${i}`, "turn", i)),
  );
  let visits = 0;
  const first = p.state.messagesByID["step-0"];
  Object.defineProperty(p.state.messagesByID, "step-0", {
    configurable: true,
    get() {
      visits++;
      return first;
    },
  });
  const old = p.state.repliesByID["reply:turn"].segments[0];
  p.apply({
    op: "part.upsert",
    messageID: "step-101",
    part: { id: "part-step-101", kind: "text", synthetic: false, blocks: [] },
  });
  assertEquals(visits, 0);
  assertStrictEquals(p.state.repliesByID["reply:turn"].segments[0], old);
  const previous = p.state.repliesByID["reply:turn"];
  let segmentVisits = 0;
  const historicalID = previous.segments[0].messageID;
  Object.defineProperty(previous.segments[0], "messageID", {
    configurable: true,
    get() {
      segmentVisits++;
      return historicalID;
    },
  });
  let flattened = 0;
  Object.defineProperty(previous.message, "parts", {
    get() {
      flattened++;
      return [];
    },
  });
  p.apply({
    op: "part.upsert",
    messageID: "step-51",
    part: { id: "part-step-51", kind: "text", synthetic: false, blocks: [] },
  });
  assertEquals(
    flattened,
    0,
    "a middle-segment replacement cannot force the previous grouped parts getter",
  );
  assertEquals(
    segmentVisits,
    0,
    "part replacement uses indexed segment membership without visiting historical segments",
  );
});

Deno.test("part updates and grouped Copy preparation do not traverse history", async () => {
  const messages = Array.from(
    { length: 102 },
    (_, i) => ({
      ...step(`step-${String(i).padStart(3, "0")}`, "turn", i),
      parts: [{
        id: `text-${i}`,
        kind: "text" as const,
        synthetic: false,
        blocks: [],
      }],
    }),
  );
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  const calls: unknown[] = [];
  connection.subscribe = () => {};
  connection.supports = () => false;
  connection.rpc.call = (method, params) => {
    if (method !== "session.messages") return Promise.resolve([]) as never;
    calls.push(params);
    return Promise.resolve(
      fixturePage("tstv1-s", messages, (params as { before?: string }).before),
    ) as never;
  };
  const owner = createTranscript(
    { sidecarId: "server", sessionID: "tstv1-s" },
    () => connection,
    () => undefined,
    (read) => read(),
  );
  try {
    owner.temperature("screen");
    for (let i = 0; i < 40; i++) await Promise.resolve();
    assertEquals(owner.state.messageIDs.length, 20);
    assertEquals(
      JSON.parse(JSON.stringify(owner.state.content)).messages.length,
      20,
      "explicit compatibility export retains canonical messages",
    );
    let visits = 0;
    const historyID = owner.state.messageIDs[0],
      history = owner.state.messagesByID[historyID];
    Object.defineProperty(owner.state.messagesByID, historyID, {
      configurable: true,
      get() {
        visits++;
        return history;
      },
    });
    const ids = owner.state.messageIDs;
    for (let i = 1; i <= 1000; i++) {
      owner.receive("server", {
        t: "content",
        sessionID: "tstv1-s",
        clock: {
          epoch: owner.state.clock!.epoch,
          seq: owner.state.clock!.seq + 1,
        },
        event: {
          op: "part.upsert",
          messageID: "step-101",
          part: { id: "text-101", kind: "text", synthetic: false, blocks: [] },
        },
      });
    }
    assertEquals(visits, 0);
    assertStrictEquals(owner.state.messageIDs, ids);
    const countBeforeCopy = calls.length;
    assertEquals(
      owner.residentSource?.("step-101", (part) => part.id),
      undefined,
    );
    assertEquals(
      owner.prepareSource?.("step-101", (part) => part.id),
      undefined,
    );
    assertStrictEquals(owner.state.messageIDs, ids);
    assertEquals(calls.length, countBeforeCopy);
    while (owner.state.olderCursor) await owner.older();
    const result = owner.residentSource?.("step-101", (part) => part.id);
    assertEquals(
      result,
      Array.from({ length: 102 }, (_, i) => `text-${i}`).join("\n\n"),
    );
    assertEquals(calls.length, 11);
    owner.temperature("cold");
    assertEquals(owner.state.messageIDs, []);
    assertEquals(owner.state.replyIDs, []);
  } finally {
    owner.stop();
    connection.stop();
  }
});

Deno.test("detached Copy reads the selected parked singleton without publishing a page", async () => {
  const reply = step("step-29", "turn-29", 29);
  const messages = Array.from(
    { length: 29 },
    (_, i) => step(`step-${i}`, `turn-${i}`, i),
  ).concat(reply);
  const history: unknown[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  connection.subscribe = () => {};
  connection.supports = () => false;
  connection.rpc.call = (method, params) => {
    if (method === "history.messages") {
      history.push(params);
      return Promise.resolve(fixturePage(reply.sessionID, [{
        ...reply,
        parts: [{
          id: "detached-text",
          kind: "text",
          synthetic: false,
          blocks: [],
        }],
      }])) as never;
    }
    if (method === "session.messages") {
      history.push(params);
      return Promise.resolve(
        fixturePage(
          reply.sessionID,
          messages,
          (params as { before?: string }).before,
        ),
      ) as never;
    }
    return Promise.resolve([]) as never;
  };
  const owner = createTranscript(
    { sidecarId: "server", sessionID: reply.sessionID },
    () => connection,
    () => undefined,
    (read) => read(),
  );
  try {
    owner.temperature("screen");
    for (let i = 0; i < 40; i++) await Promise.resolve();
    const boundary = {
      turnID: "turn-29",
      firstID: reply.id,
      lastID: reply.id,
      complete: true,
    };
    owner.projection.boundaries([boundary]);
    owner.projection.park([reply.id]);
    const { messageIDs, olderCursor, clock, revision } = owner.state;
    const record = owner.state.messagesByID[reply.id];
    const offset = history.length;
    assertEquals(
      owner.residentSource?.(reply.id, (part) => part.id),
      undefined,
    );
    await owner.prepareSource?.(reply.id, (part) => part.id);
    assertEquals(history.slice(offset), [{
      sessionID: reply.sessionID,
      before: undefined,
      scope: { messageIDs: [reply.id], bodyOnly: true },
    }]);
    assertStrictEquals(owner.state.messageIDs, messageIDs);
    assertStrictEquals(owner.state.messagesByID[reply.id], record);
    assertEquals(owner.state.olderCursor, olderCursor);
    assertStrictEquals(owner.state.clock, clock);
    assertEquals(owner.state.revision, revision);
    assertEquals(owner.projection.materialized(reply.id), false);
    assertEquals(
      owner.residentSource?.(reply.id, (part) => part.id),
      "detached-text",
    );
    owner.projection.boundaries([{ ...boundary, firstID: "another" }]);
    assertEquals(
      owner.residentSource?.(reply.id, (part) => part.id),
      undefined,
    );
  } finally {
    owner.stop();
    connection.stop();
  }
});

Deno.test("prepareSource skips speculative copy-source prefetch while transcript has no live baseline", async () => {
  const reply = step("step-cached", "turn-cached", 1);
  const newest = Promise.withResolvers<ReturnType<typeof fixturePage>>();
  const historyCalls: { params: unknown; options: unknown }[] = [];
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  connection.subscribe = () => {};
  connection.supports = () => false;
  connection.rpc.call = (method, params, options) => {
    if (method === "session.messages") {
      return newest.promise as never;
    }
    if (method === "history.messages") {
      historyCalls.push({ params, options });
      return Promise.resolve(fixturePage(reply.sessionID, [{
        ...reply,
        parts: [{
          id: "detached-cached",
          kind: "text",
          synthetic: false,
          blocks: [],
        }],
      }])) as never;
    }
    return Promise.resolve([]) as never;
  };
  const owner = createTranscript(
    { sidecarId: "server", sessionID: reply.sessionID },
    () => connection,
    () => undefined,
    (read) => read(),
  );
  try {
    owner.seedCachedPreview?.({ items: [reply] }, true);
    owner.temperature("screen");
    const boundary = {
      turnID: "turn-cached",
      firstID: reply.id,
      lastID: reply.id,
      complete: true,
    };
    owner.projection.boundaries([boundary]);
    assertEquals(owner.state.syncState, "cached");
    // Hover/focus on a clockless cached preview must not call history.messages.
    assertEquals(
      owner.prepareSource?.(reply.id, (part) => part.id),
      undefined,
    );
    assertEquals(historyCalls, []);

    // Once the live baseline arrives and the singleton is parked, prepareSource
    // runs with background presentation.
    newest.resolve(fixturePage(reply.sessionID, [reply]));
    for (let i = 0; i < 40; i++) await Promise.resolve();
    assertEquals(owner.state.syncState, "live");
    owner.projection.boundaries([boundary]);
    owner.projection.park([reply.id]);
    await owner.prepareSource?.(reply.id, (part) => part.id);
    assertEquals(historyCalls.length, 1);
    assertEquals(historyCalls[0].params, {
      sessionID: reply.sessionID,
      before: undefined,
      scope: { messageIDs: [reply.id], bodyOnly: true },
    });
    assertEquals(
      (historyCalls[0].options as { presentation?: string } | undefined)
        ?.presentation,
      "background",
    );
  } finally {
    owner.stop();
    connection.stop();
  }
});

// Addendum 7 (2.279): stored busy handoff deferrals are read as the waits
// they were; a genuine stored refusal stays one card.
const storedRecord = (
  id: string,
  facts: Record<string, unknown>,
  code = "session.busy",
): Message => ({
  id,
  sessionID: "s",
  role: "context",
  time: { created: 1 },
  parts: [{
    kind: "external",
    id: `${id}:failure`,
    name: "opencode-v2/request-failure",
    failure: {
      code,
      retry: "new-intent",
      diagnosticID: id,
      facts: {
        action: "session.prompt",
        origin: "composer",
        outcome: "rejected",
        ...facts,
      },
    },
  }],
} as Message);

Deno.test("stored busy deferrals never become records; a genuine refusal stays", () => {
  const projection = createTranscriptProjection();
  const deferrals = [1, 2, 3].map((n) =>
    storedRecord(`request:failure:d${n}`, {})
  );
  const refusal = storedRecord("request:failure:r", {}, "native.rejected");
  const nativeBusy = storedRecord("request:failure:n", { status: 409 });
  projection.reset([...deferrals, refusal]);
  projection.merge([nativeBusy]);
  projection.reconcile([deferrals[0]]);
  projection.apply({ op: "message.upsert", message: deferrals[1] });
  assertEquals(
    projection.messages().map(({ id }) => id).sort(),
    [refusal.id, nativeBusy.id].sort(),
  );
});

Deno.test("contiguous reply partitioning keeps chronological order across context rows while keeping same-turn retry continuations intact", () => {
  const prompt: Message = {
    id: "p1",
    sessionID: "tstv1-s",
    role: "user",
    time: { created: 1 },
    parts: [],
  };
  const helperFinished: Message = {
    id: "syn1",
    sessionID: "tstv1-s",
    role: "context",
    time: { created: 3 },
    parts: [{
      kind: "external",
      id: "syn1:record",
      name: "fixture/synthetic",
      activity: {
        kindLabel: "Subagent result",
        summary: {
          kind: "subagent",
          noun: "helper finished",
          plural: "helpers finished",
        },
        title: "finished",
        layout: "row",
        category: "delegation",
        tone: "normal",
      },
    }],
  };
  const retryContinuation: Message = {
    id: "syn_retry",
    sessionID: "tstv1-s",
    role: "context",
    time: { created: 3 },
    parts: [{
      kind: "external",
      id: "syn_retry:record",
      name: "fixture/synthetic",
      activity: {
        kindLabel: "Context",
        summary: {
          kind: "context",
          noun: "context record",
          plural: "context records",
        },
        title: "Context sent to model",
        layout: "row",
        category: "outgoing",
        direction: "outgoing",
        tone: "normal",
      },
    }],
  };
  assertEquals(isSameTurnContinuationContext(helperFinished), false);
  assertEquals(isSameTurnContinuationContext(retryContinuation), true);

  const a1 = step("a1", "p1", 2);
  const a2 = step("a2", "p1", 4);
  const byID: Record<string, Message> = {
    p1: prompt,
    a1,
    syn1: helperFinished,
    syn_retry: retryContinuation,
    a2,
  };
  assertEquals(
    partitionReplyRuns(
      "reply:p1",
      ["a1", "syn1", "a2"],
      (id) => byID[id],
      replyKey,
    ),
    [
      { key: "reply:p1", ids: ["a1"] },
      { key: "reply:p1:1", ids: ["a2"] },
    ],
  );
  assertEquals(
    partitionReplyRuns(
      "reply:p1",
      ["a1", "syn_retry", "a2"],
      (id) => byID[id],
      replyKey,
    ),
    [{ key: "reply:p1", ids: ["a1", "a2"] }],
  );

  // Live insert + removal of an intervening context boundary splits and merges cleanly.
  const projection = createTranscriptProjection();
  projection.reset([prompt, a1, a2]);
  assertEquals(projection.state.records.keys, ["p1", "reply:p1"]);
  projection.apply({ op: "message.upsert", message: helperFinished });
  assertEquals(projection.state.records.keys, [
    "p1",
    "reply:p1",
    "activity:syn1",
    "reply:p1:1",
  ]);
  assertEquals(projection.state.repliesByID["reply:p1"].messageIDs, ["a1"]);
  assertEquals(projection.state.repliesByID["reply:p1:1"].messageIDs, ["a2"]);
  projection.apply({ op: "message.remove", messageID: "syn1" });
  assertEquals(projection.state.records.keys, ["p1", "reply:p1"]);
  assertEquals(projection.state.repliesByID["reply:p1"].messageIDs, [
    "a1",
    "a2",
  ]);

  // Same-turn outgoing retry continuation keeps both attempts in one reply.
  const retryProjection = createTranscriptProjection();
  retryProjection.reset([prompt, a1, retryContinuation, a2]);
  assertEquals(retryProjection.state.repliesByID["reply:p1"].messageIDs, [
    "a1",
    "a2",
  ]);
  assertEquals(retryProjection.state.repliesByID["reply:p1:1"], undefined);
});

Deno.test("2.389: reconcile updates an inbox prompt promoted to committed history even with a matching revision", () => {
  const projection = createTranscriptProjection();
  const queued: Message = {
    id: "msg_queued",
    sessionID: "tstv1-s",
    role: "user",
    time: { created: 10 },
    inbox: { delivery: "queue" },
    parts: [{ id: "p1", kind: "text", synthetic: false, blocks: [] }],
  };
  const newer: Message = {
    id: "msg_newer",
    sessionID: "tstv1-s",
    role: "user",
    time: { created: 20 },
    parts: [{ id: "p2", kind: "text", synthetic: false, blocks: [] }],
  };
  const source = {
    clock: { epoch: "e1", seq: 1 },
    revisions: { msg_queued: 1, msg_newer: 1 },
  };
  projection.reconcile([newer, queued], source);
  assertEquals(projection.state.messageIDs, ["msg_newer", "msg_queued"]);
  assertEquals([...projection.state.queuedIDs], ["msg_queued"]);

  const promoted: Message = {
    id: "msg_queued",
    sessionID: "tstv1-s",
    role: "user",
    time: { created: 10 },
    parts: [{ id: "p1", kind: "text", synthetic: false, blocks: [] }],
  };
  projection.reconcile([promoted, newer], source);
  assertEquals(projection.state.messageIDs, ["msg_queued", "msg_newer"]);
  assertEquals([...projection.state.queuedIDs], []);
  assertEquals(
    projection.state.messagesByID["msg_queued"].role === "user"
      ? projection.state.messagesByID["msg_queued"].inbox
      : undefined,
    undefined,
  );
});

Deno.test("2.393: shouldDemoteProvisional demotes on message/part evidence or committed phase, never on pending/failed decorations", () => {
  assertEquals(shouldDemoteProvisional("message", undefined), true);
  assertEquals(shouldDemoteProvisional("message", "pending"), true);
  assertEquals(shouldDemoteProvisional("part", "pending"), true);
  assertEquals(shouldDemoteProvisional("part", "failed"), true);
  assertEquals(shouldDemoteProvisional("part", undefined), true);
  assertEquals(shouldDemoteProvisional(undefined, "committed"), true);
  assertEquals(shouldDemoteProvisional(undefined, "pending"), false);
  assertEquals(shouldDemoteProvisional(undefined, "failed"), false);
  assertEquals(shouldDemoteProvisional(undefined, undefined), false);
});

Deno.test("2.393: prompt committed via part.upsert never renders below newer reconciled or live history", () => {
  const projection = createTranscriptProjection();
  const t458 = Date.UTC(2026, 11, 25, 16, 58, 22);
  const t459 = Date.UTC(2026, 11, 25, 16, 59, 51);
  const t503a = Date.UTC(2026, 11, 25, 17, 3, 28);
  const t503b = Date.UTC(2026, 11, 25, 17, 3, 54);

  const prompt458: UserMessage = {
    ...pendingMessage("msg_458", "tstv1-s", [{
      kind: "text",
      text: "4:58 PM",
    }]),
    time: { created: t458 },
  };
  projection.send({
    intent: { clientID: "tab", key: "send_458" },
    message: prompt458,
    phase: "pending",
  });

  // Native part confirms delivery before message.upsert arrives.
  projection.apply({
    op: "part.upsert",
    messageID: prompt458.id,
    part: {
      id: "prt_458_native",
      kind: "text",
      synthetic: false,
      blocks: [{ b: "paragraph", inline: [{ i: "text", text: "4:58 PM" }] }],
    },
  });
  assertEquals(projection.committed(prompt458.id), true);
  assertEquals(projection.entry(prompt458.id)?.send?.phase, "committed");

  // Authoritative newest page (5:03 PM) arrives without 4:58 PM (already older
  // than the newest 10 items). 4:58 PM must stay ABOVE 5:03 PM.
  const page503: Message[] = [
    { ...step("msg_459_reply", "msg_older", t459), sourceOrder: 10713 },
    {
      ...pendingMessage("msg_503_prompt", "tstv1-s", [{
        kind: "text",
        text: "5:03 PM",
      }]),
      time: { created: t503a },
      sourceOrder: 10750,
    },
    { ...step("msg_503_reply", "msg_503_prompt", t503b), sourceOrder: 10768 },
  ];
  projection.reconcile(page503, {
    clock: { epoch: "e1", seq: 10 },
    revisions: {
      msg_459_reply: 1,
      msg_503_prompt: 1,
      msg_503_reply: 1,
    },
  });

  assertEquals(projection.state.messageIDs, [
    "msg_458",
    "msg_459_reply",
    "msg_503_prompt",
    "msg_503_reply",
  ]);
  assertEquals(projection.state.replyIDs, [
    "send_458",
    "reply:msg_older",
    "msg_503_prompt",
    "reply:msg_503_prompt",
  ]);
  assertEquals(projection.state.records.keys, [
    "send_458",
    "reply:msg_older",
    "msg_503_prompt",
    "reply:msg_503_prompt",
  ]);

  // Also verify live newer messages arriving right after part.upsert stay below
  // the earlier committed prompt even without reconcile.
  const live = createTranscriptProjection();
  live.send({
    intent: { clientID: "tab", key: "send_458_live" },
    message: prompt458,
    phase: "pending",
  });
  live.apply({
    op: "part.upsert",
    messageID: prompt458.id,
    part: {
      id: "prt_458_native",
      kind: "text",
      synthetic: false,
      blocks: [{ b: "paragraph", inline: [{ i: "text", text: "4:58 PM" }] }],
    },
  });
  live.apply({
    op: "message.upsert",
    message: {
      ...pendingMessage("msg_503_live", "tstv1-s", [{
        kind: "text",
        text: "5:03 PM",
      }]),
      time: { created: t503a },
      sourceOrder: 10750,
    },
  });
  assertEquals(live.state.messageIDs, ["msg_458", "msg_503_live"]);
  assertEquals(live.state.replyIDs, ["send_458_live", "msg_503_live"]);
  assertEquals(live.state.records.keys, ["send_458_live", "msg_503_live"]);
});

Deno.test("2.393: insertOrderedKey keeps sourceOrder monotonic across a sourceOrder-less pivot with clock skew", () => {
  const mk = (
    id: string,
    created: number,
    sourceOrder?: number,
  ): UserMessage => ({
    ...pendingMessage(id, "tstv1-s", [{ kind: "text", text: id }]),
    time: { created },
    ...(sourceOrder !== undefined ? { sourceOrder } : {}),
  });
  const byID: Record<string, UserMessage> = {
    p1: mk("p1", 10, 100),
    u: mk("u", 50),
    p2: mk("p2", 60, 200),
    // Promoted queued prompt: higher sourceOrder than p2, earlier created clock than u.
    p3: mk("p3", 40, 250),
    // Earlier sourceOrder than p1, later created clock than u.
    p0: mk("p0", 90, 50),
  };
  const order = (a: Message, b: Message) =>
    a.sourceOrder !== undefined && b.sourceOrder !== undefined
      ? a.sourceOrder - b.sourceOrder || a.id.localeCompare(b.id)
      : a.time.created - b.time.created || a.id.localeCompare(b.id);
  const meta = (m: Message) => ({
    rank: 0,
    hasSourceOrder: m.sourceOrder !== undefined,
  });

  const withP3 = insertOrderedKey(
    ["p1", "u", "p2"],
    "p3",
    (id) => byID[id],
    order,
    meta,
  );
  assertEquals(withP3, ["p1", "u", "p2", "p3"]);

  const withP0 = insertOrderedKey(
    withP3,
    "p0",
    (id) => byID[id],
    order,
    meta,
  );
  assertEquals(withP0, ["p0", "p1", "u", "p2", "p3"]);

  // End-to-end through projection: both messageIDs and replyIDs preserve sourceOrder.
  const projection = createTranscriptProjection();
  projection.reconcile([byID.p1, byID.p2]);
  projection.send({
    intent: { clientID: "tab", key: "send_u" },
    message: byID.u,
    phase: "pending",
  });
  projection.apply({
    op: "part.upsert",
    messageID: "u",
    part: {
      id: "prt_u",
      kind: "text",
      synthetic: false,
      blocks: [{ b: "paragraph", inline: [{ i: "text", text: "u" }] }],
    },
  });
  projection.reconcile([byID.p3, byID.p0]);
  assertEquals(projection.state.messageIDs, ["p0", "p1", "u", "p2", "p3"]);
  assertEquals(projection.state.replyIDs, ["p0", "p1", "send_u", "p2", "p3"]);
});

Deno.test("2.408: isInTurnActivityRecord, replyRunFactsForSlice, and projection absorb mid-turn system/permission rows and keep live runStatus/isTailRun on tail slice only", () => {
  const prompt: Message = {
    id: "p1",
    sessionID: "tstv1-s",
    role: "user",
    time: { created: 1 },
    parts: [],
  };
  const systemRow = (id: string, created: number): ContextMessage => ({
    id,
    sessionID: "tstv1-s",
    role: "context",
    time: { created },
    parts: [{
      kind: "external",
      id: `${id}:record`,
      name: "fixture/system",
      activity: {
        kindLabel: "System",
        summary: {
          kind: "system",
          noun: "system update",
          plural: "system updates",
        },
        title: "System",
        detail: "Instructions updated",
        layout: "row",
        category: "system",
        tone: "normal",
      },
    }],
  });
  const permissionRow = (
    id: string,
    created: number,
    active = false,
  ): Message => ({
    id,
    sessionID: "tstv1-s",
    role: "context",
    time: { created },
    parts: [{
      kind: "external",
      id: `${id}:outcome`,
      name: "fixture/request-outcome",
      activity: {
        kindLabel: "Permission",
        summary: {
          kind: "permission",
          noun: "permission",
          plural: "permissions",
        },
        title: active ? "Permission pending" : "Permission once",
        detail: "external_directory",
        layout: "row",
        category: "record",
        tone: "normal",
        state: {
          key: active ? "pending" : "once",
          label: active ? "pending" : "once",
          facts: { active, terminal: !active },
        },
      },
    }],
  });
  const outgoingShell: Message = {
    id: "out_shell",
    sessionID: "tstv1-s",
    role: "context",
    time: { created: 15 },
    parts: [{
      kind: "external",
      id: "out_shell:record",
      name: "fixture/shell",
      activity: {
        kindLabel: "User shell",
        summary: {
          kind: "shell",
          noun: "shell command",
          plural: "shell commands",
        },
        title: "You ran shell",
        layout: "row",
        direction: "outgoing",
        category: "outgoing",
        tone: "normal",
      },
    }],
  };
  const compaction: Message = {
    id: "cmp1",
    sessionID: "tstv1-s",
    role: "context",
    time: { created: 50 },
    parts: [{
      kind: "external",
      id: "cmp1:record",
      name: "fixture/compaction",
      activity: {
        kindLabel: "Compaction",
        title: "Context compacted",
        layout: "boundary",
        category: "compaction",
        tone: "normal",
      },
    }],
  };
  const subagent: Message = {
    id: "sub1",
    sessionID: "tstv1-s",
    role: "context",
    time: { created: 55 },
    parts: [{
      kind: "external",
      id: "sub1:record",
      name: "fixture/synthetic",
      activity: {
        kindLabel: "Subagent result",
        summary: {
          kind: "subagent",
          noun: "helper finished",
          plural: "helpers finished",
        },
        title: "finished",
        layout: "row",
        category: "delegation",
        tone: "normal",
      },
    }],
  };

  const questionOutcome: Message = {
    id: "q_out",
    sessionID: "tstv1-s",
    role: "context",
    time: { created: 56 },
    parts: [{
      kind: "external",
      id: "q_out:outcome",
      name: "fixture/request-outcome",
      activity: {
        kindLabel: "Question",
        summary: { kind: "question", noun: "question", plural: "questions" },
        title: "Question answered",
        layout: "row",
        category: "record",
        tone: "normal",
        state: {
          key: "answered",
          label: "answered",
          facts: { active: false, terminal: true },
        },
      },
    }],
  };
  const formOutcome: Message = {
    id: "f_out",
    sessionID: "tstv1-s",
    role: "context",
    time: { created: 57 },
    parts: [{
      kind: "external",
      id: "f_out:outcome",
      name: "fixture/request-outcome",
      activity: {
        kindLabel: "Form",
        summary: { kind: "form", noun: "form", plural: "forms" },
        title: "Form answered",
        layout: "row",
        category: "record",
        tone: "normal",
        state: {
          key: "answered",
          label: "answered",
          facts: { active: false, terminal: true },
        },
      },
    }],
  };

  assertEquals(isInTurnActivityRecord(systemRow("s1", 2)), true);
  assertEquals(isInTurnActivityRecord(permissionRow("perm1", 3, false)), true);
  assertEquals(isInTurnActivityRecord(permissionRow("perm_p", 3, true)), false);
  assertEquals(isInTurnActivityRecord(outgoingShell), false);
  assertEquals(isInTurnActivityRecord(compaction), false);
  assertEquals(isInTurnActivityRecord(subagent), false);
  assertEquals(isInTurnActivityRecord(questionOutcome), false);
  assertEquals(isInTurnActivityRecord(formOutcome), false);
  assertEquals(
    isInTurnActivityRecord({
      ...systemRow("s_anchor", 4),
      replyTo: "s_anchor",
    }),
    false,
  );

  // replyRunFactsForSlice restricts whole-turn runStatus/retryEvidence to tail.
  const liveFacts = {
    runStatus: { turnID: "p1", at: 100, state: "running" as const },
    retryEvidence: [],
  };
  assertEquals(replyRunFactsForSlice(liveFacts, true), liveFacts);
  assertEquals(replyRunFactsForSlice(liveFacts, false), {
    runStatus: undefined,
    retryEvidence: undefined,
  });

  // Historical rows lacking replyTo: pre-prompt & post-turn stay outside;
  // mid-turn system + settled permission rows are absorbed into one reply run.
  const preSys = systemRow("sys_pre", 0);
  const midSys = systemRow("sys_mid", 25);
  const midPerm = permissionRow("perm_mid", 35, false);
  const postSys = systemRow("sys_post", 90);
  const a1 = step("a1", "p1", 10);
  const a2 = step("a2", "p1", 30);
  const a3: AssistantMessage = {
    ...step("a3", "p1", 40),
    time: { created: 40 },
    runStatus: { turnID: "p1", at: 40, state: "running" },
  };
  const proj = createTranscriptProjection();
  proj.reset([preSys, prompt, a1, midSys, a2, midPerm, a3, postSys]);
  assertEquals(proj.state.replyIDs, ["sys_pre", "p1", "reply:p1", "sys_post"]);
  assertEquals(proj.state.repliesByID["sys_mid"], undefined);
  assertEquals(proj.state.repliesByID["perm_mid"], undefined);
  assertEquals(proj.state.repliesByID["reply:p1"].messageIDs, [
    "a1",
    "sys_mid",
    "a2",
    "perm_mid",
    "a3",
  ]);
  assertEquals(proj.state.repliesByID["reply:p1"].isTailRun, true);
  assertEquals(proj.state.repliesByID["reply:p1"].runStatus?.state, "running");

  // Removing an absorbed record updates the reply cleanly without crashing.
  proj.apply({ op: "message.remove", messageID: "sys_mid" });
  assertEquals(proj.state.repliesByID["reply:p1"].messageIDs, [
    "a1",
    "a2",
    "perm_mid",
    "a3",
  ]);

  // Removing trailing assistant releases trailing absorbed record back to standalone.
  proj.apply({ op: "message.remove", messageID: "a3" });
  assertEquals(proj.state.repliesByID["reply:p1"].messageIDs, ["a1", "a2"]);
  assertEquals(proj.state.repliesByID["perm_mid"]?.messageIDs, ["perm_mid"]);

  // Genuine mid-turn compaction splits into 2 slices: only tail slice owns
  // isTailRun=true and live runStatus; earlier slice stays settled.
  const split = createTranscriptProjection();
  const aBefore = step("a_before", "p1", 10);
  const aAfter: AssistantMessage = {
    ...step("a_after", "p1", 60),
    time: { created: 60 },
    runStatus: { turnID: "p1", at: 60, state: "running" },
  };
  split.reset([prompt, aBefore, compaction, aAfter]);
  assertEquals(split.state.records.keys, [
    "p1",
    "reply:p1",
    "cmp1",
    "reply:p1:1",
  ]);
  assertEquals(split.state.repliesByID["reply:p1"].isTailRun, false);
  assertEquals(split.state.repliesByID["reply:p1"].runStatus, undefined);
  assertEquals(split.state.repliesByID["reply:p1:1"].isTailRun, true);
  assertEquals(
    split.state.repliesByID["reply:p1:1"].runStatus?.state,
    "running",
  );

  // Removing, parking, or retaining away the leading assistant a1 from
  // [p1, a1, system, a2] rebuilds surviving reply runs before releasing the
  // absorbed system row so orderGroup never reads deleted a1.
  for (const mode of ["remove", "park", "retain"] as const) {
    const leading = createTranscriptProjection();
    const sys = systemRow("sys_between", 20);
    leading.reset([prompt, step("a1", "p1", 10), sys, step("a2", "p1", 30)]);
    assertEquals(leading.state.repliesByID["reply:p1"].messageIDs, [
      "a1",
      "sys_between",
      "a2",
    ]);
    assertEquals(leading.state.repliesByID["sys_between"], undefined);
    if (mode === "remove") {
      leading.apply({ op: "message.remove", messageID: "a1" });
    } else if (mode === "park") {
      leading.park(["a1"]);
    } else {
      leading.retain(new Set(["p1", "sys_between", "a2"]));
    }
    assertEquals(leading.state.replyIDs, ["p1", "sys_between", "reply:p1"]);
    assertEquals(
      leading.state.repliesByID["sys_between"]?.messageIDs,
      ["sys_between"],
    );
    assertEquals(
      leading.state.repliesByID["reply:p1"]?.messageIDs,
      ["a2"],
    );
  }
});

Deno.test("2.466: isQueuedInboxMessage and idle projection keep stranded inbox prompts queued without pending dots", () => {
  const steerInbox: UserMessage = {
    id: "msg_stranded_steer",
    sessionID: "tstv1-s",
    role: "user",
    time: { created: 20 },
    inbox: { delivery: "steer" },
    parts: [{ id: "p_s", kind: "text", synthetic: false, blocks: [] }],
  };
  const queueInbox: UserMessage = {
    id: "msg_stranded_queue",
    sessionID: "tstv1-s",
    role: "user",
    time: { created: 30 },
    inbox: { delivery: "queue" },
    parts: [{ id: "p_q", kind: "text", synthetic: false, blocks: [] }],
  };
  const committedUser: UserMessage = {
    id: "msg_committed",
    sessionID: "tstv1-s",
    role: "user",
    time: { created: 10 },
    parts: [{ id: "p_c", kind: "text", synthetic: false, blocks: [] }],
  };
  const ctxMsg: ContextMessage = {
    id: "msg_ctx",
    sessionID: "tstv1-s",
    role: "context",
    time: { created: 15 },
    parts: [],
  };

  assertEquals(isQueuedInboxMessage(steerInbox), true);
  assertEquals(isQueuedInboxMessage(queueInbox), true);
  assertEquals(isQueuedInboxMessage(committedUser), false);
  assertEquals(isQueuedInboxMessage(step("a1", "msg_committed", 12)), false);
  assertEquals(isQueuedInboxMessage(ctxMsg), false);
  assertEquals(isQueuedInboxMessage(undefined), false);

  // Idle session with stranded inbox prompts: queuedIDs includes them, reply.pending stays false.
  const p = createTranscriptProjection();
  p.reset([
    committedUser,
    step("a1", "msg_committed", 12),
    steerInbox,
    queueInbox,
  ]);
  assertEquals([...p.state.queuedIDs], [
    "msg_stranded_steer",
    "msg_stranded_queue",
  ]);
  assertEquals(p.state.repliesByID["msg_stranded_steer"]?.pending, false);
  assertEquals(p.state.repliesByID["msg_stranded_queue"]?.pending, false);

  // Transitioning busy -> idle clears reply.pending while preserving queuedIDs.
  p.busy(true);
  assertEquals(p.state.repliesByID["msg_stranded_steer"]?.pending, true);
  assertEquals(p.state.repliesByID["msg_stranded_queue"]?.pending, true);
  p.busy(false);
  assertEquals([...p.state.queuedIDs], [
    "msg_stranded_steer",
    "msg_stranded_queue",
  ]);
  assertEquals(p.state.repliesByID["msg_stranded_steer"]?.pending, false);
  assertEquals(p.state.repliesByID["msg_stranded_queue"]?.pending, false);

  // Delivery (inbox cleared) removes the item from queuedIDs while idle.
  p.apply({
    op: "message.upsert",
    message: { ...steerInbox, inbox: undefined },
  });
  assertEquals([...p.state.queuedIDs], ["msg_stranded_queue"]);
  assertEquals(p.state.repliesByID["msg_stranded_steer"]?.pending, false);

  // Removal clears the remaining stranded inbox item cleanly.
  p.apply({ op: "message.remove", messageID: "msg_stranded_queue" });
  assertEquals([...p.state.queuedIDs], []);
});
