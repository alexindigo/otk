// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AdapterEvent,
  type CorrelationID,
  createAdapterReducer,
  type MessageID,
  type PartFact,
  type PartID,
  type RequestID,
  type SessionID,
  type TaskFact,
  type TaskID,
  transcriptMessages,
  type TurnID,
  type WatchID,
  type WorkspaceRef,
} from "../mod.ts";

const sessionID = "s" as SessionID;
const messageID = "m" as MessageID;
const partID = "p" as PartID;
const watchID = "w" as WatchID;
const turnID = "turn" as TurnID;

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function createTrace() {
  const reducer = createAdapterReducer("current");
  let state = reducer.initial;
  let seq = 0;
  return {
    get state() {
      return state;
    },
    push(
      event: AdapterEvent,
      token = "current",
      assigned = token === "current" ? ++seq : 100,
      runtimeID?: string,
    ) {
      state = reducer.reduce(state, {
        startToken: token,
        seq: assigned,
        runtimeID,
        event,
      });
    },
  };
}

function reset(parts: readonly PartFact[]): AdapterEvent {
  return {
    type: "transcript.reset",
    sessionID,
    watchID,
    messages: [{ id: messageID, order: 1, role: "assistant", parts }],
    consistency: "cut",
    coverage: "complete",
    historyRevision: "initial",
  };
}

function delta(
  offset: number,
  baseRevision: number,
  text: string,
): Extract<AdapterEvent, { type: "part.delta" }> {
  return {
    type: "part.delta",
    sessionID,
    messageID,
    partID,
    field: "text",
    offset,
    baseRevision,
    revision: baseRevision + 1,
    text,
  };
}

Deno.test("transcript cuts fence starts and validate UTF-16 appends and revisions", () => {
  const trace = createTrace();
  trace.push(delta(0, 0, "before reset"));
  expect(
    trace.state.transcripts.size === 0,
    "Pre-reset deltas must not create a transcript",
  );
  trace.push(reset([{ id: partID, kind: "text", text: "🐈" }]));
  const previous = trace.state;
  trace.push(delta(2, 0, " old"), "old");
  expect(
    trace.state === previous,
    "Old start must not mutate the new projection",
  );
  trace.push(delta(2, 0, " ok"));
  const good = trace.state.transcripts.get(sessionID);
  const part = transcriptMessages(good)[0].parts[0];
  expect(
    part.kind === "text" && part.text === "🐈 ok" && !good?.needsRewatch,
    "UTF-16 delta was not applied",
  );
  trace.push(delta(5, 0, " stale base"));
  const stale = trace.state.transcripts.get(sessionID);
  expect(stale?.needsRewatch, "Wrong revision did not mark a gap");
  expect(
    transcriptMessages(stale)[0].parts[0] === part,
    "Invalid delta changed the visible part",
  );
  trace.push(reset([{ id: partID, kind: "text", text: "🐈" }]));
  trace.push(delta(1, 0, " wrong offset"));
  expect(
    trace.state.transcripts.get(sessionID)?.needsRewatch,
    "Code point offset was accepted as UTF-16",
  );
  trace.push(reset([{ id: partID, kind: "text", text: "new" }]));
  expect(
    !trace.state.transcripts.get(sessionID)?.needsRewatch,
    "A fresh reset did not repair the projection",
  );
  trace.push({
    type: "transcript.invalid",
    sessionID,
    historyRevision: "next",
    reason: "revert",
  });
  expect(
    trace.state.transcripts.get(sessionID)?.historyRevision === "next",
    "History revision did not advance",
  );
});

Deno.test("runtime recycle expires its resources without closing continuing or unrelated work", () => {
  const trace = createTrace();
  const callback = "callback" as RequestID;
  const durable = "durable" as RequestID;
  const messageRequest = "message-request" as RequestID;
  const runtimeTask = "runtime-task" as TaskID;
  const durableTask = "durable-task" as TaskID;
  const other = "other" as SessionID;
  trace.push({ type: "turn.started", sessionID, turn: { id: turnID } });
  trace.push({
    type: "request.upsert",
    request: {
      id: callback,
      sessionID,
      kind: "permission",
      lifetime: { kind: "callback", runtimeID: "old" },
      automation: "allowed",
    },
  });
  trace.push({
    type: "request.upsert",
    request: {
      id: callback,
      sessionID: other,
      kind: "permission",
      lifetime: { kind: "callback", runtimeID: "old" },
      automation: "allowed",
    },
  });
  trace.push({
    type: "request.upsert",
    request: {
      id: durable,
      sessionID,
      kind: "extension",
      lifetime: { kind: "durable" },
      automation: "allowed",
    },
  });
  trace.push({
    type: "request.upsert",
    request: {
      id: messageRequest,
      sessionID,
      kind: "question",
      lifetime: { kind: "message", messageID },
      automation: "human-only",
    },
  });
  trace.push({
    type: "task.upsert",
    task: {
      id: runtimeTask,
      sessionID,
      turnID,
      lifetime: { kind: "runtime", runtimeID: "old" },
      status: "running",
    },
  });
  trace.push({
    type: "task.upsert",
    task: {
      id: durableTask,
      sessionID,
      turnID,
      lifetime: { kind: "durable" },
      status: "running",
    },
  });
  trace.push({
    type: "turn.ended",
    sessionID,
    turnID,
    outcome: "completed",
    resumable: false,
  });
  expect(
    !trace.state.turns.get(sessionID)?.has(turnID),
    "Ended turn stayed active",
  );
  expect(
    trace.state.tasks.get(sessionID)?.get(runtimeTask)?.status === "running",
    "Turn end stopped a continuing task",
  );
  trace.push({
    type: "runtime.restarted",
    scope: { sessionID },
    previousRuntimeID: "old",
    runtimeID: "new",
  });
  const offers = trace.state.requests.get(sessionID);
  expect(
    offers && !offers.has(callback) && offers.has(messageRequest),
    "Wrong request lifetime expired",
  );
  const fallback = offers.get(durable);
  expect(
    fallback?.kind === "unknown" && fallback.nativeKind === "extension" &&
      fallback.automation === "human-only",
    "Unknown request did not become a safe visible fallback",
  );
  expect(
    trace.state.requests.get(other)?.has(callback),
    "Session restart crossed its boundary",
  );
  expect(
    trace.state.tasks.get(sessionID)?.get(runtimeTask)?.status ===
      "interrupted",
    "Runtime task stayed active",
  );
  expect(
    trace.state.tasks.get(sessionID)?.get(durableTask)?.status === "running",
    "Durable task did not survive",
  );
});

Deno.test("metadata preserves parts and unknown parts remain visible", () => {
  const trace = createTrace();
  trace.push(reset([{ id: partID, kind: "extension" } as unknown as PartFact]));
  trace.push({
    type: "message.upsert",
    sessionID,
    mode: "metadata",
    message: { id: messageID, role: "assistant", order: 2, parts: [] },
  });
  const message = transcriptMessages(trace.state.transcripts.get(sessionID))[0];
  const part = message.parts[0];
  expect(
    message.order === 2 && part.kind === "unknown" &&
      part.nativeKind === "extension" &&
      (part.payload as { readonly kind?: string } | undefined)?.kind ===
        "extension",
    "Metadata dropped an unknown part or its native payload",
  );
});

Deno.test("open taxonomy values stay visible and settle through safe fallbacks", () => {
  const trace = createTrace();
  const parent = "parent" as SessionID;
  trace.push({
    type: "session.upsert",
    session: {
      id: sessionID,
      workspace: "/work" as WorkspaceRef,
      relations: [
        { kind: "branch", sessionID: parent, label: "retry" },
        { kind: "mirror", sessionID: parent },
      ],
      activeOptions: { model: "m1", plan: true },
      activity: { authority: "live", work: "active", activeTurnIDs: [turnID] },
    },
  });
  const session = trace.state.sessions.get(sessionID);
  expect(
    session?.relations?.[0].kind === "branch" &&
      session.relations[0].label === "retry" &&
      session.relations[1].kind === "mirror" &&
      session.activeOptions?.plan === true,
    "Open relation kinds, labels or active options were lost",
  );
  trace.push({
    type: "transcript.reset",
    sessionID,
    watchID,
    messages: [{ id: messageID, order: 1, role: "narrator", parts: [] }],
    consistency: "cut",
    coverage: "complete",
    historyRevision: "initial",
  });
  expect(
    transcriptMessages(trace.state.transcripts.get(sessionID))[0]?.role ===
      "narrator",
    "Unknown message role was not kept",
  );
  trace.push({
    type: "turn.started",
    sessionID,
    turn: {
      id: turnID,
      trigger: "scheduled",
      consumedInputs: ["a" as CorrelationID, "b" as CorrelationID],
      appliedOptions: { model: "m1" },
    },
  });
  const turn = trace.state.turns.get(sessionID)?.get(turnID);
  expect(
    turn?.trigger === "scheduled" && turn.consumedInputs?.length === 2 &&
      turn.appliedOptions?.model === "m1",
    "Turn trigger, consumed inputs or applied options were lost",
  );
  const paused = "paused" as TaskID;
  const skipped = "skipped" as TaskID;
  const runtimeTask = "runtime-task" as TaskID;
  for (
    const task of [
      { id: paused, lifetime: { kind: "turn", turnID }, status: "paused" },
      { id: skipped, lifetime: { kind: "durable" }, status: "running" },
      {
        id: runtimeTask,
        lifetime: { kind: "runtime", runtimeID: "old" },
        status: "waiting",
      },
    ] as const
  ) {
    trace.push({ type: "task.upsert", task: { ...task, sessionID } });
  }
  trace.push({
    type: "request.upsert",
    request: {
      id: "offer" as RequestID,
      sessionID,
      kind: "permission",
      lifetime: { kind: "durable" },
      automation: "allowed",
    },
  });
  trace.push({
    type: "turn.ended",
    sessionID,
    turnID,
    outcome: "timed-out",
    resumable: true,
  });
  const tasks = () => trace.state.tasks.get(sessionID);
  expect(
    tasks()?.get(paused)?.status === "interrupted",
    "Unknown outcome left an unknown-status turn task open",
  );
  expect(
    trace.state.endedTurns.get(sessionID)?.get(turnID)?.outcome ===
      "timed-out",
    "Unknown turn outcome was not kept",
  );
  trace.push({
    type: "task.ended",
    sessionID,
    taskID: skipped,
    status: "skipped",
  });
  expect(
    tasks()?.get(skipped)?.status === "skipped",
    "Unknown task end status was not kept",
  );
  trace.push({
    type: "runtime.restarted",
    scope: "instance",
    previousRuntimeID: "old",
    runtimeID: "new",
  });
  expect(
    tasks()?.get(runtimeTask)?.status === "interrupted",
    "Restart left an unknown-status runtime task open",
  );
  trace.push({
    type: "request.resolved",
    sessionID,
    requestID: "offer" as RequestID,
    by: "superseded",
  });
  expect(
    !trace.state.requests.get(sessionID)?.has("offer" as RequestID),
    "Unknown resolution kind left the request pending",
  );
  trace.push({
    type: "transcript.invalid",
    sessionID,
    reason: "rewrite",
    historyRevision: "next",
  });
  const transcript = trace.state.transcripts.get(sessionID);
  expect(
    transcript?.needsRewatch === true && transcript.historyRevision === "next",
    "Unknown invalidation reason did not require a rewatch",
  );
});

Deno.test("unknown event types leave an active transcript intact", () => {
  const trace = createTrace();
  trace.push(reset([]));
  const before = trace.state.transcripts;
  trace.push(
    { type: "extension.updated", sessionID } as unknown as AdapterEvent,
  );
  expect(trace.state.seq === 2, "Unknown event did not consume its sequence");
  expect(trace.state.transcripts === before, "Unknown event touched history");
});

for (const kind of ["recognized", "retired", "unknown"]) {
  Deno.test(`sequence gaps survive ${kind} envelopes`, () => {
    const trace = createTrace();
    trace.push(reset([{ id: partID, kind: "text", text: "before" }]));
    trace.push({
      type: "runtime.restarted",
      scope: "instance",
      previousRuntimeID: "retired",
      runtimeID: "live",
    });
    const event = kind === "unknown"
      ? { type: "extension.updated", sessionID } as unknown as AdapterEvent
      : { type: "status", state: "connected" } as const;
    trace.push(event, "current", 4, kind === "retired" ? "retired" : "live");
    expect(trace.state.seq === 4, "Envelope did not consume its sequence");
    expect(
      trace.state.transcripts.get(sessionID)?.needsRewatch,
      "Envelope concealed the missing sequence 3",
    );
    expect(
      trace.state.status?.state ===
        (kind === "recognized" ? "connected" : undefined),
      "Reducer applied an ignored event or dropped a recognized event",
    );
    trace.push(delta(6, 0, " after the gap"), "current", 5, "live");
    const part = transcriptMessages(trace.state.transcripts.get(sessionID))[0]
      .parts[0];
    expect(
      part.kind === "text" && part.text === "before",
      "A later delta mutated the gap-marked transcript",
    );
    trace.push(
      reset([{ id: partID, kind: "text", text: "after" }]),
      "current",
      6,
    );
    expect(
      !trace.state.transcripts.get(sessionID)?.needsRewatch,
      "A fresh snapshot did not clear the gap",
    );
  });
}

Deno.test("new runtime expires old resources and fences late envelopes", () => {
  const trace = createTrace();
  const other = "other" as SessionID;
  const offer = (
    id: string,
    owner: SessionID,
    runtimeID: string,
  ): AdapterEvent => ({
    type: "request.upsert",
    request: {
      id: id as RequestID,
      sessionID: owner,
      kind: "permission",
      lifetime: { kind: "callback", runtimeID },
      automation: "allowed",
    },
  });
  const task: TaskFact = {
    id: "runtime" as TaskID,
    sessionID,
    lifetime: { kind: "runtime", runtimeID: "older" },
    status: "running",
  };
  trace.push({ type: "task.upsert", task });
  trace.push(offer("obsolete", sessionID, "older"));
  trace.push(offer("current", sessionID, "new"));
  trace.push(offer("untouched", other, "older"));
  trace.push({
    type: "runtime.restarted",
    scope: { sessionID },
    runtimeID: "new",
  });
  expect(
    trace.state.requests.get(sessionID)?.size === 1,
    "Wrong callbacks expired",
  );
  expect(
    trace.state.requests.get(other)?.size === 1,
    "Restart crossed sessions",
  );
  expect(
    trace.state.tasks.get(sessionID)?.get(task.id)?.status === "interrupted",
    "Task with an obsolete runtime kept running",
  );

  trace.push(offer("late", sessionID, "older"));
  trace.push({ type: "task.upsert", task });
  trace.push(reset([]), "current", 8, "older");
  expect(
    trace.state.requests.get(sessionID)?.size === 1,
    "Late callback returned",
  );
  expect(
    trace.state.tasks.get(sessionID)?.get(task.id)?.status === "interrupted",
    "Late task came back to life",
  );
  expect(
    !trace.state.transcripts.has(sessionID),
    "A retired envelope installed a watch",
  );
  trace.push(
    { type: "runtime.restarted", scope: "instance", runtimeID: "newer" },
    "current",
    9,
  );
  expect(
    trace.state.sessionRuntimes.size === 0,
    "Instance restart kept session runtimes",
  );
  expect(
    trace.state.requests.get(other)?.size === 0,
    "Instance restart left a callback",
  );
  trace.push(offer("late", other, "new"), "current", 10);
  expect(
    trace.state.requests.get(other)?.size === 0,
    "Old session runtime survived instance restart",
  );
});

Deno.test("turn settlement touches only its active turn-owned tasks, then session removal clears projections", () => {
  const trace = createTrace();
  trace.push({
    type: "session.upsert",
    session: {
      id: sessionID,
      activity: { authority: "live", work: "none", activeTurnIDs: [] },
    },
  });
  trace.push(reset([]));
  trace.push({
    type: "runtime.restarted",
    scope: { sessionID },
    runtimeID: "current",
  });
  trace.push({ type: "options.updated", sessionID, options: [] });
  trace.push({ type: "options.updated", options: [] });
  trace.push({ type: "capabilities.updated", sessionID, capabilities: {} });
  trace.push({
    type: "request.upsert",
    request: {
      id: "offer" as RequestID,
      sessionID,
      kind: "permission",
      lifetime: { kind: "durable" },
      automation: "allowed",
    },
  });
  const otherTurn = "other-turn" as TurnID;
  trace.push({ type: "turn.started", sessionID, turn: { id: turnID } });
  trace.push({ type: "turn.started", sessionID, turn: { id: otherTurn } });
  const turnTask = "turn-task" as TaskID;
  const continuing = "continuing" as TaskID;
  const otherTask = "other-task" as TaskID;
  trace.push({
    type: "task.upsert",
    task: {
      id: turnTask,
      sessionID,
      lifetime: { kind: "turn", turnID },
      status: "pending",
    },
  });
  trace.push({
    type: "task.upsert",
    task: {
      id: continuing,
      sessionID,
      turnID,
      lifetime: { kind: "runtime", runtimeID: "current" },
      status: "running",
    },
  });
  trace.push({
    type: "task.upsert",
    task: {
      id: otherTask,
      sessionID,
      lifetime: { kind: "turn", turnID: otherTurn },
      status: "running",
    },
  });
  trace.push({
    type: "turn.ended",
    sessionID,
    turnID,
    outcome: "completed",
    resumable: false,
  });
  const tasks = trace.state.tasks.get(sessionID);
  expect(
    tasks?.get(turnTask)?.status === "completed",
    "Turn-owned task stayed pending",
  );
  expect(
    tasks?.get(continuing)?.status === "running",
    "Independent task ended",
  );
  expect(
    tasks?.get(otherTask)?.status === "running",
    "Unrelated turn task ended",
  );
  trace.push({ type: "session.remove", sessionID });
  const {
    sessions,
    transcripts,
    requests,
    turns,
    endedTurns,
    options,
    capabilities,
    sessionRuntimes,
  } = trace.state;
  expect(
    [
      sessions,
      transcripts,
      requests,
      trace.state.tasks,
      turns,
      endedTurns,
      options,
      capabilities,
      sessionRuntimes,
    ].every((map) => !map.has(sessionID)),
    "Session removal left owned state behind",
  );
  expect(options.has(undefined), "Session removal cleared instance options");
});

Deno.test("stale full messages preserve part revisions and text after final is invalid", () => {
  const trace = createTrace();
  const prefix = { id: partID, kind: "text", text: "🐈" } as const;
  trace.push(reset([prefix]));
  trace.push(delta(2, 0, " ok"));
  trace.push({
    type: "message.upsert",
    sessionID,
    mode: "full",
    message: { id: messageID, order: 2, role: "assistant", parts: [prefix] },
  });
  trace.push(delta(5, 1, "!"));
  const final = { ...prefix, text: "🐈 ok!" };
  trace.push({
    type: "part.final",
    sessionID,
    messageID,
    partID,
    revision: 3,
    part: final,
  });
  const before = trace.state.transcripts.get(sessionID);
  const part = before?.messages.get(messageID)?.parts.get(partID);
  expect(
    part && "final" in part && part.final && part.fact.kind === "text" &&
      part.fact.text === final.text &&
      !before?.needsRewatch,
    "Stale snapshot broke the continuation or final marker",
  );
  trace.push(delta(6, 3, " unwanted"));
  const after = trace.state.transcripts.get(sessionID);
  expect(
    after?.needsRewatch &&
      after.messages.get(messageID)?.parts.get(partID) === part,
    "Delta changed a final part",
  );
});

Deno.test("tool output deltas honor UTF-16 offset and revision", () => {
  const trace = createTrace();
  trace.push(
    reset([{
      id: partID,
      kind: "tool",
      name: "fixture",
      status: "running",
      output: "🐈",
    }]),
  );
  trace.push({ ...delta(2, 0, " output"), field: "tool.output" });
  const transcript = trace.state.transcripts.get(sessionID);
  const part = transcriptMessages(transcript)[0].parts[0];
  expect(
    part.kind === "tool" && part.output === "🐈 output" &&
      !transcript?.needsRewatch,
    "Tool output did not append",
  );
  trace.push({ ...delta(8, 1, "!"), field: "tool.output" });
  expect(
    trace.state.transcripts.get(sessionID)?.needsRewatch,
    "Invalid output offset was accepted",
  );
});
