// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch, assertStrictEquals } from "@std/assert";
import { fromFileUrl, join, toFileUrl } from "@std/path";
import type { ContextMessage, Message, Part } from "@otk/protocol";
import {
  createTranscriptProjection,
  hasContinuingAssistantAfter,
  isCollapsibleSilentTurn,
  isFoldableIntervalRow,
  overlayTurnPathCollapse,
  partitionProgressiveTurnSteps,
  projectIntervalStops,
  projectQuestionTranscript,
  projectReplyTurnPath,
  projectTurnPathCollapse,
  turnPathRevealOwner,
  visibleTurnPathKeys,
} from "@otk/client";
import {
  firstLeadingTurnPathSegment,
  preReplyTurnPathStops,
  questionTurnLeadingWork,
  summarizeTurnStepStops,
} from "../components/turn-path-collapse.ts";
import { workRuns } from "../components/work-log.ts";
import { unknownPartPresentation } from "../components/parts/unknown-part.ts";

function context(
  id: string,
  title: string,
  activity: Partial<
    NonNullable<Extract<Part, { kind: "external" }>["activity"]>
  > = {},
): ContextMessage {
  return {
    id,
    role: "context",
    sessionID: "s",
    time: { created: 1000 },
    parts: [{
      id: `${id}:part`,
      kind: "external",
      name: `fixture/${id}`,
      activity: {
        kindLabel: "Context",
        title,
        category: "record",
        layout: "row",
        tone: "normal",
        ...activity,
      },
    }],
  };
}

function assistant(
  id: string,
  count: number,
  prose = true,
  live = false,
): Message {
  const tools: Part[] = Array.from({ length: count }, (_, n) => ({
    id: `${id}:${n}`,
    kind: "tool",
    call: {
      tool: "bash",
      callID: `${id}:${n}`,
      command: `echo ${n}`,
      output: `result ${n}`,
      status: live && n === count - 1 ? "running" : "completed",
      time: {
        start: 2000 + n * 100,
        ...(live && n === count - 1 ? {} : { end: 2050 + n * 100 }),
      },
    },
  }));
  return {
    id,
    role: "assistant",
    sessionID: "s",
    agent: "build",
    model: { provider: "fixture", model: "scripted" },
    time: { created: 2000, ...(live ? {} : { completed: 6000 }) },
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    interrupted: false,
    parts: [
      ...tools,
      ...(prose
        ? [{
          id: `${id}:text`,
          kind: "text" as const,
          synthetic: false,
          blocks: [{
            b: "paragraph" as const,
            inline: [{ i: "text" as const, text: "Done" }],
          }],
        }]
        : []),
    ],
  };
}

function project(messages: Message[]) {
  const projection = createTranscriptProjection();
  projection.reset(
    messages.map((message, sourceOrder) => ({ ...message, sourceOrder })),
  );
  return projection.state;
}

function beforeSteps(state: ReturnType<typeof project>, owner: string) {
  const reply = state.repliesByID[owner];
  const runs = workRuns({
    parts: reply.message.parts,
    segments: reply.segments,
    terminal: reply.message.role === "assistant" &&
      !!reply.message.time.completed,
    now: 6000,
    presentation: (part) =>
      part.kind === "tool"
        ? {
          work: { start: part.call.time.start, end: part.call.time.end },
          run: {
            label: part.call.tool === "bash" ? part.call.command : "Action",
          },
        }
        : unknownPartPresentation(part),
  });
  return preReplyTurnPathStops(
    state.turnPathCollapse.leadingWork.get(owner)?.stops,
    projectReplyTurnPath({
      ownerID: owner,
      segments: reply.segments,
      runs: runs.runs,
    }).before,
  );
}

Deno.test("2.427: automation + 30 reply steps has one 31-step fold in exact source order", () => {
  const state = project([
    context("automation", 'Automation "nightly"'),
    assistant("a", 30),
  ]);
  const collapse = state.turnPathCollapse;
  const owner = "reply:a";
  assertEquals(collapse.keys, [owner]);
  assertEquals(visibleTurnPathKeys(collapse, state.records.keys), [owner]);
  const leading = collapse.leadingWork.get(owner)!;
  assertEquals(leading.rowKeys, ["activity:automation"]);
  assertEquals(leading.stops[0].records?.[0].messageID, "automation");
  const stops = beforeSteps(state, owner);
  const segments =
    partitionProgressiveTurnSteps(stops, true, `${owner}:before`).segments;
  assertEquals(segments.length, 1);
  assertEquals(segments[0].kind, "fold");
  assertEquals(summarizeTurnStepStops(stops).count, 31);
  assertEquals(stops[0].label, 'Automation "nightly"');
  assertEquals(
    stops.slice(1).flatMap((s) => s.toolDetails?.map((d) => d.id) ?? []),
    Array.from({ length: 30 }, (_, n) => `a:${n}`),
  );
  assertEquals(summarizeTurnStepStops(stops).durationMs, 3950);
});

Deno.test("2.439: historical interim and final subagent reports join five reply steps in one seven-step fold", () => {
  for (const key of ["running", "unknown"]) {
    const interim = context("interim", "update", {
      summary: { kind: "subagent", noun: "helper", plural: "helpers" },
      entity: { label: "Junior", sessionID: "child" },
      detail: "Menu, then join for the package",
      state: {
        key,
        label: key,
        facts: key === "running"
          ? { active: true, terminal: false }
          : { active: null, terminal: null },
      },
    });
    const final = context("final", "finished", {
      summary: { kind: "subagent", noun: "helper", plural: "helpers" },
      entity: { label: "General", sessionID: "other-child" },
      detail: "Review source",
      state: {
        key: "completed",
        label: "completed",
        facts: { active: false, terminal: true },
      },
    });
    const state = project([interim, final, assistant("a", 5)]);
    const collapse = state.turnPathCollapse;
    assertEquals(collapse.keys, ["reply:a"], key);
    assertEquals(visibleTurnPathKeys(collapse, state.records.keys), [
      "reply:a",
    ]);
    const stops = beforeSteps(state, "reply:a");
    assertEquals(stops.slice(0, 2).map((s) => s.executionState), [
      "completed",
      "completed",
    ]);
    assertEquals(
      stops.slice(0, 2).flatMap((s) =>
        s.records?.map((r) => r.messageID) ?? []
      ),
      [
        "interim",
        "final",
      ],
    );
    const segments =
      partitionProgressiveTurnSteps(stops, true, "reply:a:before").segments;
    assertEquals(
      segments.map((s) => [s.kind, summarizeTurnStepStops(s.stops).count]),
      [["fold", 7]],
    );
    assertEquals(collapse.folds.size, 0);
    assertEquals(collapse.compactedIntervals.size, 0);
    assertEquals(collapse.leadingOwners.get("activity:interim"), "reply:a");

    const tail = project([interim, final]);
    assertEquals(tail.turnPathCollapse.keys, ["activity:interim"]);
    assertEquals(tail.turnPathCollapse.leadingWork.size, 0);
    assertEquals(tail.turnPathCollapse.compactedIntervals.size, 0);
    assertEquals(tail.turnPathCollapse.folds.size, 0);
    assertEquals(
      projectIntervalStops(
        tail.records.groups["activity:interim"],
        tail.repliesByID,
      )[0].executionState,
      "live",
    );
  }
});

Deno.test("2.431: lone events stay visible before prose; accompanying tools still form one fold", () => {
  for (
    const record of [
      context("future-event", "Future event"),
      context("junior", "Junior finished", {
        summary: { kind: "subagent", noun: "helper", plural: "helpers" },
        detail: "Review source",
      }),
    ]
  ) {
    for (const count of [0, 1, 4, 30]) {
      const state = project([record, assistant("a", count)]);
      assertEquals(state.turnPathCollapse.keys, ["reply:a"]);
      const stops = beforeSteps(state, "reply:a");
      const segments = partitionProgressiveTurnSteps(stops, true).segments;
      assertEquals(segments.length, 1);
      assertEquals(segments[0].kind, count === 0 ? "visible" : "fold");
      assertEquals(summarizeTurnStepStops(stops).count, count + 1);
      const group = state.records.groups[state.records.keys[0]];
      assertEquals(isFoldableIntervalRow(group, state.repliesByID), true);
      if (record.id === "junior") {
        assertEquals(stops[0].label, "Junior finished - Review source");
        assertEquals(stops[0].preview, stops[0].label);
      }
    }
  }
});

Deno.test("2.427: recovered interval failures fold with a failure badge, stopping failures stay visible", () => {
  const failure = context("shell-error", "Shell: Killed by SIGTERM", {
    tone: "error",
    work: { kind: "shell" },
  });
  const recovered = project([failure, assistant("a", 1)]);
  assertEquals(recovered.turnPathCollapse.keys, ["reply:a"]);
  const stops = beforeSteps(recovered, "reply:a");
  assertEquals(stops[0].kind, "error");
  assertEquals(stops[0].executionState, "completed");
  assertEquals(
    summarizeTurnStepStops(stops).badges.map((b) => [b.kind, b.count]),
    [["tool-shell", 1], ["error", 1]],
  );
  const live = project([failure, assistant("a", 2, false, true)]);
  assertEquals(
    partitionProgressiveTurnSteps(beforeSteps(live, "reply:a"), false).segments
      .map((s) => [s.kind, summarizeTurnStepStops(s.stops).count]),
    [["fold", 2], ["visible", 1]],
  );
  for (
    const tail of [[], [
      {
        id: "u",
        role: "user",
        sessionID: "s",
        time: { created: 7000 },
        parts: [],
      } satisfies Message,
    ]]
  ) {
    const stopping = project([failure, ...tail]);
    assertEquals(stopping.turnPathCollapse.compactedIntervals.size, 0);
    assertEquals(stopping.turnPathCollapse.leadingWork.size, 0);
    assertEquals(stopping.turnPathCollapse.folds.size, 0);
  }
});

Deno.test("2.427: user, outgoing, pending, waiting and session boundaries fence leading work", () => {
  const user: Message = {
    id: "u",
    role: "user",
    sessionID: "s",
    time: { created: 1500 },
    parts: [],
  };
  const fences = [
    user,
    context("outgoing", "! shell", {
      direction: "outgoing",
      work: { kind: "shell" },
    }),
    context("permission", "Permission", {
      summary: {
        kind: "permission",
        noun: "permission",
        plural: "permissions",
      },
      state: {
        key: "pending",
        label: "Pending",
        facts: { active: true, terminal: false },
      },
    }),
    context("question", "Question", {
      state: {
        key: "pending",
        label: "Pending",
        facts: { active: false, terminal: false },
      },
    }),
    context("waiting", "Waiting", {
      state: {
        key: "future-waiting",
        label: "Waiting",
        facts: { active: false, terminal: false },
      },
    }),
    context("boundary", "Compaction", {
      layout: "boundary",
      category: "compaction",
    }),
  ];
  for (const fence of fences) {
    const state = project([
      context("lead", "Leading"),
      fence,
      assistant("a", 1),
    ]);
    assertEquals(
      state.turnPathCollapse.leadingOwners.has("activity:lead"),
      false,
      fence.id,
    );
    assertEquals(state.turnPathCollapse.leadingWork.size, 0, fence.id);
  }
});

Deno.test("2.431: singleton tool intervals and silent turns still fold; adjacent events use one fold", () => {
  for (
    const messages of [[context("one", "One", { work: { kind: "shell" } })], [
      assistant("a", 1, false),
    ]]
  ) {
    const state = project(messages);
    assertEquals(state.turnPathCollapse.keys.length, 1);
    assertEquals(
      state.turnPathCollapse.folds.size +
        state.turnPathCollapse.compactedIntervals.size,
      1,
    );
  }
  const state = project([context("one", "One"), context("two", "Two")]);
  const group = state.records.groups["activity:one"];
  const groups = {
    first: { ...group, key: "first", members: ["one"] },
    second: { ...group, key: "second", members: ["two"] },
  };
  const collapse = projectTurnPathCollapse({
    keys: ["first", "second"],
    groups,
    replies: state.repliesByID,
  });
  assertEquals(collapse.keys.length, 1);
  assertEquals(collapse.folds.size, 1);
  assertEquals(
    [...collapse.folds.values()][0].stops.flatMap((s) =>
      s.records?.map((r) => r.messageID) ?? []
    ),
    ["one", "two"],
  );
});

Deno.test("2.431: lone finish and event intervals stay unwrapped at a tail or user fence", () => {
  for (
    const record of [
      context("automation", 'Automation "nightly"'),
      context("junior", "Junior finished", {
        summary: { kind: "subagent", noun: "helper", plural: "helpers" },
      }),
    ]
  ) {
    for (
      const tail of [[], [{
        id: "u",
        role: "user" as const,
        sessionID: "s",
        time: { created: 7000 },
        parts: [],
      }]]
    ) {
      const state = project([record, ...tail]);
      const collapse = state.turnPathCollapse;
      assertEquals(collapse.keys[0], `activity:${record.id}`);
      assertEquals(collapse.compactedIntervals.size, 0);
      assertEquals(collapse.folds.size, 0);
    }
  }
});

Deno.test("2.431: two grouped milestones still compact into a two-step fold", () => {
  const state = project(
    ["one", "two"].map((id) =>
      context(id, "Junior finished", {
        summary: { kind: "subagent", noun: "helper", plural: "helpers" },
      })
    ),
  );
  const collapse = state.turnPathCollapse;
  assertEquals(collapse.folds.size + collapse.compactedIntervals.size, 1);
  const stops = projectIntervalStops(
    state.records.groups[state.records.keys[0]],
    state.repliesByID,
  );
  assertEquals(summarizeTurnStepStops(stops).count, 2);
  assertEquals(
    partitionProgressiveTurnSteps(stops, true).segments[0].kind,
    "fold",
  );
});

Deno.test("2.427: mixed silent and interval work is absorbed with reversible reveal ownership", () => {
  const state = project([
    context("one", "One"),
    assistant("silent", 2, false),
    context("two", "Two"),
    assistant("a", 1),
  ]);
  const collapse = state.turnPathCollapse;
  const leading = collapse.leadingWork.get("reply:a")!;
  assertEquals(leading.rowKeys, [
    "activity:one",
    "reply:silent",
    "activity:two",
  ]);
  assertEquals(summarizeTurnStepStops(beforeSteps(state, "reply:a")).count, 5);
  for (const row of leading.rowKeys) {
    assertEquals(turnPathRevealOwner(collapse, row), "reply:a");
    assertEquals(collapse.leadingOwners.get(row), "reply:a");
  }
  assertEquals(turnPathRevealOwner(collapse, "reply:a"), "reply:a");
  const split = overlayTurnPathCollapse(collapse, {
    revertKey: "revert:x",
    revertKeys: [
      "activity:one",
      "reply:silent",
      "revert:x",
      "activity:two",
      "reply:a",
    ],
  });
  assertEquals(split.keys, [
    "silent-turns:reply:silent",
    "revert:x",
    "reply:a",
  ]);
  assertEquals(split.leadingWork.get("reply:a")?.rowKeys, ["activity:two"]);
  const protectedState = overlayTurnPathCollapse(collapse, {
    confirmationID: "one",
  });
  assertEquals(protectedState.keys.includes("activity:one"), true);
  assertEquals(protectedState.leadingOwners.has("activity:one"), false);
});

Deno.test("2.427: continuing follow-up cannot cross a user, outgoing row, or protected revert", () => {
  const state = project([context("one", "One"), assistant("a", 1)]);
  const input = {
    keys: state.records.keys,
    groups: state.records.groups,
    replies: state.repliesByID,
  };
  assertEquals(hasContinuingAssistantAfter(input.keys, 0, input), true);
  assertEquals(
    hasContinuingAssistantAfter(
      ["activity:one", "missing", "reply:a"],
      0,
      input,
    ),
    false,
  );
  const stopped = overlayTurnPathCollapse(state.turnPathCollapse, {
    revertKey: "revert:x",
    revertKeys: ["activity:one", "revert:x", "reply:a"],
  });
  assertEquals(stopped.leadingWork.size, 0);
});

Deno.test("2.427: shell context retains shell kind, duration and original records", () => {
  const state = project([
    context("shell", "Shell finished", { work: { kind: "shell" } }),
  ]);
  const stop = projectIntervalStops(
    state.records.groups["activity:shell"],
    state.repliesByID,
  )[0];
  assertEquals(stop.kind, "tool-shell");
  assertEquals(stop.startedAt, 1000);
  assertEquals(stop.records?.[0].part, state.messagesByID.shell.parts[0]);
});

Deno.test("2.427: recovered admission never masks an active member or pending decision", () => {
  const failed = context("failed", "Failed", { tone: "error" });
  const pending = context("pending", "Question", {
    state: {
      key: "pending",
      label: "Pending",
      facts: { active: false, terminal: false },
    },
  });
  const state = project([failed, pending, assistant("a", 1)]);
  const group = state.records.groups["activity:failed"];
  assertEquals(
    isFoldableIntervalRow(group, state.repliesByID, undefined, {
      recoveredByFollowUp: true,
    }),
    false,
  );
  assertEquals(state.turnPathCollapse.leadingWork.size, 0);
  const withFailurePart = context("part-failure", "Failed");
  const part = withFailurePart.parts[0];
  if (part.kind !== "external") throw new Error("Expected external");
  part.failure = {
    code: "test.failed",
    retry: "none",
    diagnosticID: "failure",
  };
  const recovered = project([withFailurePart, assistant("a", 1)]);
  assertEquals(
    recovered.turnPathCollapse.leadingWork.get("reply:a")?.stops[0].kind,
    "error",
  );
  const activeTool = context("active-tool", "Active tool");
  activeTool.parts = assistant("tool", 1, false, true).parts;
  const activeState = project([activeTool, assistant("a", 1)]);
  assertEquals(activeState.turnPathCollapse.leadingWork.size, 0);
  const mixedOutgoing = context("mixed-outgoing", "Incoming");
  mixedOutgoing.parts.push(
    ...context("out", "! shell", {
      direction: "outgoing",
    }).parts,
  );
  const outgoingState = project([mixedOutgoing, assistant("a", 1)]);
  assertEquals(outgoingState.turnPathCollapse.leadingWork.size, 0);
  const silentFailure = assistant("stopped", 0, false);
  silentFailure.parts.push(part);
  const stoppedAssistant = project([silentFailure]);
  assertEquals(stoppedAssistant.turnPathCollapse.keys, ["reply:stopped"]);
  assertEquals(stoppedAssistant.turnPathCollapse.folds.size, 0);
  const continuedAssistant = project([silentFailure, assistant("a", 1)]);
  assertEquals(continuedAssistant.turnPathCollapse.keys, ["reply:a"]);
  assertEquals(
    continuedAssistant.turnPathCollapse.leadingWork.get("reply:a")?.rowKeys,
    ["reply:stopped"],
  );
});

Deno.test("2.427: pre-reply composition retains every identity without changing the own-only run", () => {
  const state = project([context("one", "One"), assistant("a", 2)]);
  const leading = state.turnPathCollapse.leadingWork.get("reply:a")!.stops;
  assertEquals(preReplyTurnPathStops(leading, []), leading);
  assertEquals(preReplyTurnPathStops(), []);
  const own = beforeSteps(state, "reply:a").slice(1);
  assertStrictEquals(preReplyTurnPathStops(undefined, own), own);
  assertEquals(preReplyTurnPathStops(leading, own).map((stop) => stop.id), [
    ...leading.map((stop) => stop.id),
    ...own.map((stop) => stop.id),
  ]);
});

Deno.test("2.427: a question or failed reply stays visible without stranding an adjacent leading fold", () => {
  const question = assistant("question", 1, false);
  question.time = { created: 2000 };
  question.parts.push({
    id: "question:pending",
    kind: "tool",
    call: {
      tool: "question",
      callID: "question:pending",
      status: "pending",
      time: { start: 3000 },
      questions: [{ text: "Continue?", options: [] }],
    },
  });
  const state = project([context("lead", "Leading"), question]);
  assertEquals(state.turnPathCollapse.keys, ["reply:question"]);
  assertEquals(
    partitionProgressiveTurnSteps(beforeSteps(state, "reply:question"), false)
      .segments.map((
        segment,
      ) => [segment.kind, summarizeTurnStepStops(segment.stops).count]),
    [["fold", 2], ["visible", 1]],
  );
  const failed = assistant("failed", 1);
  if (failed.role !== "assistant") throw new Error("Expected assistant");
  failed.runStatus = {
    turnID: "failed",
    at: 6000,
    state: "failed",
    cause: "Failed",
  };
  const stopped = project([context("lead", "Leading"), failed]);
  assertEquals(stopped.turnPathCollapse.keys, ["reply:failed"]);
  assertEquals(
    stopped.turnPathCollapse.leadingWork.get("reply:failed")?.rowKeys,
    ["activity:lead"],
  );
});

Deno.test("2.427: question slices receive leading rows and the reply reveal owner", async () => {
  const session = await Deno.readTextFile(
    new URL("../components/SessionView.tsx", import.meta.url),
  );
  const question = await Deno.readTextFile(
    new URL("../components/QuestionTurnMessages.tsx", import.meta.url),
  );
  const branch = session.slice(session.indexOf("<QuestionTurnMessages"));
  assertMatch(branch, /leadingOwner=\{reply\(\)\s*\.key\}/);
  assertMatch(branch, /leadingStops=\{/);
  assertMatch(branch, /renderLeadingRows=\{/);
  assertMatch(question, /questionTurnLeadingWork\(\s*index\(\)/);
});

Deno.test("2.427: StepRun assigns leading rows to one segment, not every matching segment", async () => {
  const message = await Deno.readTextFile(
    new URL("../components/Message.tsx", import.meta.url),
  );
  assertMatch(
    message,
    /firstLeadingTurnPathSegment\(segments\(\), props\.leadingStops\)/,
  );
  assertMatch(message, /index\(\) === leadingSegment\(\)/);
});

Deno.test("2.427: leading work renders once before question slices under its reveal owner", () => {
  const question = assistant("question", 1, false);
  const continuation = assistant("continuation", 0);
  if (question.role !== "assistant" || continuation.role !== "assistant") {
    throw new Error("Expected assistants");
  }
  question.replyTo = continuation.replyTo = "turn";
  question.parts.push({
    id: "question:call",
    kind: "tool",
    call: {
      tool: "question",
      callID: "q",
      status: "completed",
      time: { start: 3000, end: 4000 },
      questions: [{ text: "Continue?", options: [], answer: ["Yes"] }],
    },
  });
  const state = project([context("lead", "Leading"), question, continuation]);
  const owner = "reply:turn";
  const leading = state.turnPathCollapse.leadingWork.get(owner)!;
  const turns = projectQuestionTranscript(
    state.repliesByID[owner],
    [
      { turnID: "turn", firstID: "question", lastID: "question", calls: ["q"] },
      {
        turnID: "turn",
        firstID: "continuation",
        lastID: "continuation",
        calls: [],
      },
    ],
    state.messagesByID,
  );
  assertEquals(turns.length, 2);
  const rendered: string[] = [];
  const renderLeadingRows = () => rendered.push(...leading.rowKeys);
  const slices = turns.map((turn, index) => {
    const props = questionTurnLeadingWork(index, {
      leadingOwner: owner,
      leadingStops: leading.stops,
      renderLeadingRows,
    }, `question-turn:${turn.boundary.firstID}`);
    props.renderLeadingRows?.();
    rendered.push(...turn.questions.map((call) => call.callID));
    return props;
  });
  assertEquals(rendered, ["activity:lead", "q"]);
  assertEquals(slices[1].leadingStops, undefined);
  assertEquals(slices[1].renderLeadingRows, undefined);
  const fold = partitionProgressiveTurnSteps(
    preReplyTurnPathStops(slices[0].leadingStops),
    true,
    `${slices[0].ownerID}:before`,
  ).segments[0];
  assertEquals(fold.kind, "visible");
  assertEquals(
    turnPathRevealOwner(state.turnPathCollapse, "activity:lead"),
    owner,
  );
  assertEquals(fold.stops[0].records?.[0].messageID, "lead");
  assertEquals(
    questionTurnLeadingWork(0, {}, "question-turn:fallback").ownerID,
    "question-turn:fallback",
  );
});

Deno.test("2.427: rejected silent rows stay on the spine while following clean intervals still absorb", () => {
  const silent = assistant("silent", 2, false);
  const rejection = context("rejected", "Permission rejected", {
    summary: { kind: "permission", noun: "permission", plural: "permissions" },
    state: {
      key: "rejected",
      label: "Rejected",
      facts: { active: false, terminal: true },
    },
  }).parts[0];
  silent.parts.splice(1, 0, rejection);
  const state = project([
    context("lead", "Leading"),
    silent,
    context("clean", "Clean"),
    assistant("live", 1, false, true),
  ]);
  assertEquals(
    isCollapsibleSilentTurn(state.repliesByID["reply:silent"]),
    true,
  );
  assertEquals(state.turnPathCollapse.keys, [
    "activity:lead",
    "reply:silent",
    "reply:live",
  ]);
  assertEquals(state.turnPathCollapse.folds.size, 0);
  assertEquals(state.turnPathCollapse.members.has("reply:silent"), false);
  assertEquals(state.turnPathCollapse.leadingOwners.has("reply:silent"), false);
  const leading = state.turnPathCollapse.leadingWork.get("reply:live")!;
  assertEquals(leading.rowKeys, ["activity:clean"]);
  const segments = partitionProgressiveTurnSteps(
    beforeSteps(state, "reply:live"),
    false,
    "reply:live:before",
  ).segments;
  assertEquals(segments.map((segment) => segment.kind), [
    "visible",
  ]);
  const first = firstLeadingTurnPathSegment(segments, leading.stops);
  const rendered: string[] = [];
  let calls = 0;
  function renderLeadingRows() {
    calls++;
    rendered.push(...leading.rowKeys);
  }
  segments.forEach((_, index) => {
    if (index === first) renderLeadingRows();
  });
  assertEquals(calls, 1);
  assertEquals(rendered, ["activity:clean"]);
  assertEquals(firstLeadingTurnPathSegment(segments), -1);
  assertEquals(firstLeadingTurnPathSegment([], leading.stops), -1);
  assertEquals(
    firstLeadingTurnPathSegment(
      [{ stops: [{ id: "own" }] }, ...segments],
      leading.stops,
    ),
    1,
  );
});

Deno.test("2.427: closed real Message folds keep rejected permissions visible and preserve every record once", async () => {
  const root = fromFileUrl(new URL("../../../", import.meta.url));
  const temp = await Deno.makeTempDir({ prefix: "leading-work-render-" });
  const documentDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "document",
  );
  // Popover cleanup reads focus after SSR disposal; no DOM is used to render.
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { activeElement: null },
  });
  try {
    await Deno.writeTextFile(
      join(temp, "vite.config.ts"),
      `import config from ${JSON.stringify(join(root, "web/vite.config.ts"))};
import solid from "@solidjs/vite-plugin";
export default { ...config, plugins: [solid({ compiler: "native", ssr: true,
  hot: false, solid: { delegateEvents: false } })], logLevel: "error", build: {
  ssr: ${
        JSON.stringify(
          join(root, "packages/ui/tests/fixtures/leading-work-render.tsx"),
        )
      },
  outDir: ${JSON.stringify(join(temp, "dist"))},
  minify: false, rollupOptions: { output: { entryFileNames: "proof.mjs" } }
} };`,
    );
    const build = await new Deno.Command(Deno.execPath(), {
      cwd: root,
      args: [
        "run",
        "-A",
        "npm:vite@8.2.0",
        "build",
        "--config",
        join(temp, "vite.config.ts"),
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(build.code, 0, new TextDecoder().decode(build.stderr));
    const { renderLeadingWorkProof } = await import(
      toFileUrl(join(temp, "dist/proof.mjs")).href
    ) as {
      renderLeadingWorkProof(
        messages: Message[],
        foldsOpen: boolean,
        detailsOpen?: boolean,
      ): Promise<string>;
    };
    for (
      const tail of [[], [assistant("live", 1, false, true)], [
        context("clean", "Clean"),
        assistant("settled", 1),
      ]]
    ) {
      const silent = assistant("silent", 1, false);
      const rejection = context("rejected", "Permission rejected", {
        detail: "Protected permission detail",
        body: [{
          b: "paragraph",
          inline: [{ i: "text", text: "Original rejection body" }],
        }],
        summary: {
          kind: "permission",
          noun: "permission",
          plural: "permissions",
        },
        state: {
          key: "rejected",
          label: "Rejected",
          facts: { active: false, terminal: true },
        },
      }).parts[0];
      silent.parts.push(rejection);
      const messages = [silent, ...tail];
      const closed = await renderLeadingWorkProof(messages, false);
      assertMatch(closed, /aria-expanded="false"/);
      assertEquals(
        closed.match(/data-turn-path-kind="permission-rejected"/g)?.length,
        1,
        "The rejection must render outside the closed work fold",
      );
      assertEquals(
        closed.includes('data-turn-path-kind="tool-shell"'),
        tail.some((message) =>
          message.role === "assistant" && !message.time.completed
        ),
        "Only a live tool, never eligible completed work, may remain visible",
      );
      const detail = await renderLeadingWorkProof(messages, false, true);
      assertMatch(detail, /otk-turn-path-record-details/);
      assertEquals(detail.match(/Original rejection body/g)?.length, 1);
      const expanded = await renderLeadingWorkProof(messages, true, true);
      const ids = [...expanded.matchAll(
        /data-turn-path-kind="([^"]+)" data-turn-path-stop="([^"]+)"/g,
      )].filter((match) => match[1] !== "reply" && match[1] !== "end")
        .map((match) => match[2]);
      const expected = [
        ...beforeSteps(project(messages), "reply:silent"),
        ...tail.flatMap((message) =>
          message.role === "assistant"
            ? beforeSteps(project(messages), `reply:${message.id}`)
            : []
        ),
      ].map((stop) => stop.id);
      assertEquals(
        expected.length,
        messages.flatMap((message) =>
          message.parts.filter((part) =>
            part.kind === "tool" || part.kind === "external"
          )
        ).length,
        "Every source work record must have a rendered stop",
      );
      assertEquals(ids.toSorted(), expected.toSorted());
      assertEquals(new Set(ids).size, ids.length, "Each record renders once");
      assertEquals(expanded.match(/Original rejection body/g)?.length, 1);
    }
  } finally {
    if (documentDescriptor) {
      Object.defineProperty(globalThis, "document", documentDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "document");
    }
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("question-split turns project per-slice work without stray folds and wire isTailRun, fullSegments, sliceWork", async () => {
  const preTool: Part = {
    id: "q-pre-read",
    kind: "tool",
    call: {
      tool: "read",
      callID: "q-pre-read",
      status: "completed",
      path: "plan.md",
      loaded: [],
      time: { start: 1000, end: 1100 },
    },
  };
  const questionPart: Part = {
    id: "q-call",
    kind: "tool",
    call: {
      tool: "question",
      callID: "q-call",
      status: "completed",
      time: { start: 1200, end: 1300 },
      questions: [{ text: "Continue?", options: [], answer: ["Yes"] }],
    },
  };
  const slice0 = assistant("q-slice-0", 0, false);
  const slice1 = assistant("q-slice-1", 0, true);
  if (slice0.role !== "assistant" || slice1.role !== "assistant") {
    throw new Error("Expected assistants");
  }
  slice0.replyTo = slice1.replyTo = "turn-q";
  slice0.parts = [preTool, questionPart];

  const state = project([slice0, slice1]);
  const reply = state.repliesByID["reply:turn-q"];
  const turns = projectQuestionTranscript(
    reply,
    [
      {
        turnID: "turn-q",
        firstID: "q-slice-0",
        lastID: "q-slice-0",
        calls: ["q-call"],
      },
      {
        turnID: "turn-q",
        firstID: "q-slice-1",
        lastID: "q-slice-1",
        calls: [],
      },
    ],
    state.messagesByID,
  );
  assertEquals(turns.length, 2);

  const present = (part: Part) =>
    part.kind === "tool"
      ? {
        work: { start: part.call.time.start, end: part.call.time.end },
        run: { label: `Call ${part.call.tool}` },
      }
      : unknownPartPresentation(part);
  const slice0Work = workRuns({
    parts: turns[0].segments.flatMap((s) => s.parts),
    segments: turns[0].segments,
    terminal: true,
    now: 2000,
    presentation: present,
  });
  const slice1Work = workRuns({
    parts: turns[1].segments.flatMap((s) => s.parts),
    segments: turns[1].segments,
    terminal: true,
    now: 2000,
    presentation: present,
  });

  const path0 = projectReplyTurnPath({
    ownerID: "question-turn:q-slice-0",
    segments: turns[0].segments,
    replySegments: reply.segments,
    runs: slice0Work.runs,
  });
  const path1 = projectReplyTurnPath({
    ownerID: "question-turn:q-slice-1",
    segments: turns[1].segments,
    replySegments: reply.segments,
    runs: slice1Work.runs,
    showWorkStrip: true,
  });

  // Slice 0 preserves its pre-question work on its own spine; slice 1 has zero stray folds.
  assertEquals(path0.before.length, 1);
  assertEquals(path0.after, []);
  assertEquals(path1.before, []);
  assertEquals(path1.after, []);

  // Verify SessionView -> QuestionTurnMessages -> Message wiring.
  const session = await Deno.readTextFile(
    new URL("../components/SessionView.tsx", import.meta.url),
  );
  const question = await Deno.readTextFile(
    new URL("../components/QuestionTurnMessages.tsx", import.meta.url),
  );
  const branch = session.slice(session.indexOf("<QuestionTurnMessages"));
  assertMatch(branch, /isTailRun=\{isTailRun\(\)\}/);
  assertMatch(branch, /fullSegments=\{reply\(\)\s*\.segments\}/);
  assertMatch(branch, /sliceWork=\{/);
  assertMatch(question, /questionSliceFooterProps\(/);
  assertMatch(question, /isTailRun=\{sliceIsTailRun\(\)\}/);
  assertMatch(
    question,
    /stepWork=\{props\.sliceWork\?\.\(turn\(\), sliceIsTailRun\(\)\)\}/,
  );
  assertMatch(question, /fullSegments=\{props\.fullSegments\}/);
});
