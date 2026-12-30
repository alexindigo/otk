// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { ContextMessage, Message, Part } from "@otk/protocol";
import {
  createTranscriptProjection,
  hasContinuingAssistantAfter,
  isFoldableIntervalRow,
  overlayTurnPathCollapse,
  partitionProgressiveTurnSteps,
  projectIntervalStops,
  projectReplyTurnPath,
  projectTurnPathCollapse,
  turnPathRevealOwner,
  visibleTurnPathKeys,
} from "@otk/client";
import {
  preReplyTurnPathStops,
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

Deno.test("2.427: future records and junior milestones need no kind registration or own reply steps", () => {
  for (
    const record of [
      context("future-event", "Future event"),
      context("junior", "Junior finished", {
        summary: { kind: "subagent", noun: "helper", plural: "helpers" },
      }),
    ]
  ) {
    const state = project([record, assistant("a", 0)]);
    assertEquals(state.turnPathCollapse.keys, ["reply:a"]);
    assertEquals(
      summarizeTurnStepStops(beforeSteps(state, "reply:a")).count,
      1,
    );
    const group = state.records.groups[state.records.keys[0]];
    assertEquals(isFoldableIntervalRow(group, state.repliesByID), true);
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

Deno.test("2.427: user, outgoing, pending, active and session boundaries fence leading work", () => {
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
    context("active", "Working", {
      state: {
        key: "active",
        label: "Active",
        facts: { active: true, terminal: false },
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

Deno.test("2.427: singleton intervals and silent turns fold standalone; adjacent intervals use one fold", () => {
  for (
    const messages of [[context("one", "One")], [assistant("a", 1, false)]]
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
