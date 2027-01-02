// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type {
  AssistantMessage,
  ContextMessage,
  Part,
  ToolCall,
} from "@otk/protocol";
import {
  aggregateTurnPathBadges,
  collectTurnPathBadgeDetails,
  formatFoldDurationTooltip,
  formatFoldHoverDuration,
  formatTurnPathBadgeTooltip,
  isCollapsibleSilentTurn,
  isFoldableIntervalRow,
  isHistoricalContextStateSettled,
  isStandaloneSingleEvent,
  overlayTurnPathCollapse,
  partitionProgressiveTurnSteps,
  projectTurnPathCollapse,
  shouldFoldCompletedStretch,
  summarizeReplyCollapseFacts,
  summarizeTurnStepTiming,
  sumTurnStepDuration,
} from "../turn-path-collapse.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";
import {
  isToolTurnPathKind,
  projectIntervalStops,
  toolCallTurnPathKind,
  type TurnPathKind,
  turnPathRunStop,
  workRunTurnPathKind,
} from "../turn-path.ts";

function historicalContext(key: string, kind = "subagent"): ContextMessage {
  return {
    id: "report",
    role: "context",
    sessionID: "s",
    time: { created: 0 },
    parts: [{
      id: "report:part",
      kind: "external",
      name: "fixture/report",
      activity: {
        kindLabel: "Report",
        title: "Update",
        category: "record",
        layout: "row",
        tone: "normal",
        summary: { kind, noun: "report", plural: "reports" },
        state: {
          key,
          label: key,
          facts: key === "running"
            ? { active: true, terminal: false }
            : key === "queued" || key === "pending"
            ? { active: false, terminal: false }
            : { active: null, terminal: null },
        },
      },
    }],
  };
}

Deno.test("2.439: historical state settlement requires follow-up for snapshots and preserves decision and tool fences", () => {
  for (const recovered of [false, true]) {
    for (const key of ["running", "unknown", "pending", "queued"]) {
      const part = historicalContext(key).parts[0];
      assertEquals(
        isHistoricalContextStateSettled(part, recovered),
        recovered && (key === "running" || key === "unknown"),
        key,
      );
      for (const kind of ["permission", "question"]) {
        assertEquals(
          isHistoricalContextStateSettled(
            historicalContext(key, kind).parts[0],
            recovered,
          ),
          false,
        );
      }
      if (part.kind !== "external" || !part.activity?.state) {
        throw new Error("Expected state");
      }
      part.activity.state.facts = { active: false, terminal: true };
      assertEquals(
        isHistoricalContextStateSettled(part, recovered),
        true,
        key,
      );
    }
    for (
      const status of [
        "completed",
        "error",
        "pending",
        "running",
        "denied",
      ] as const
    ) {
      const part = assistant("tool", 1, status).parts[0];
      assertEquals(
        isHistoricalContextStateSettled(part, recovered),
        status === "completed" || status === "error",
        status,
      );
    }
  }
});

Deno.test("2.481b: authoritative settlement recomputes stale silent turns without raw live breakouts", () => {
  const projection = createTranscriptProjection();
  const unfinished = assistant("old", 1, "running");
  unfinished.time = { created: 1 };
  unfinished.parts.push(...historicalContext("running", "system").parts);
  projection.reset([unfinished]);
  const base = projection.state.turnPathCollapse;
  const settled = overlayTurnPathCollapse(base, {
    authoritativeActivity: { state: "settled" },
  });
  assertEquals(settled.folds.size, 1);
  assertEquals(
    [...settled.folds.values()][0].stops.every((stop) =>
      stop.executionState === "completed"
    ),
    true,
  );
  const unknown = overlayTurnPathCollapse(base, {
    authoritativeActivity: { state: "unknown" },
  });
  assertEquals(unknown.folds.size, 0);
  const running = overlayTurnPathCollapse(base, {
    authoritativeActivity: {
      state: "running",
      liveReplyKey: projection.state.replyIDs[0],
    },
  });
  assertEquals(running.folds.size, 0);
  const otherTurn = overlayTurnPathCollapse(base, {
    authoritativeActivity: { state: "running", liveReplyKey: "new" },
  });
  assertEquals(otherTurn.folds.size, 1);
});

Deno.test("2.481b: settled intervals suppress live snapshots but preserve pending, outgoing and unanswered fences", () => {
  const projection = createTranscriptProjection();
  projection.reset([historicalContext("running", "system")]);
  const state = projection.state;
  const group = state.records.groups["activity:report"];
  state.repliesByID.report.runStatus = { state: "running", turnID: "t", at: 1 };
  assertEquals(
    isFoldableIntervalRow(group, state.repliesByID, undefined, {
      authoritativeState: "settled",
    }),
    true,
  );
  assertEquals(
    isFoldableIntervalRow(group, state.repliesByID, undefined, {
      authoritativeState: "unknown",
    }),
    false,
  );
  assertEquals(
    projectIntervalStops(group, state.repliesByID, undefined, false)[0]
      .executionState,
    "completed",
  );
  for (const kind of ["permission", "question"]) {
    state.repliesByID.report.message = {
      ...state.repliesByID.report.message,
      parts: historicalContext("running", kind).parts,
    };
    state.repliesByID.report.segments = [{
      messageID: "report",
      parts: state.repliesByID.report.message.parts,
    }];
    assertEquals(
      isFoldableIntervalRow(group, state.repliesByID, undefined, {
        authoritativeState: "settled",
      }),
      false,
    );
    assertEquals(
      projectIntervalStops(group, state.repliesByID, undefined, false)[0]
        .executionState,
      "completed",
    );
  }
  state.repliesByID.report.message = {
    ...state.repliesByID.report.message,
    parts: historicalContext("running", "system").parts,
  };
  state.repliesByID.report.segments = [{
    messageID: "report",
    parts: state.repliesByID.report.message.parts,
  }];
  state.repliesByID.report.pending = true;
  assertEquals(
    isFoldableIntervalRow(group, state.repliesByID, undefined, {
      authoritativeState: "settled",
    }),
    false,
  );
  state.repliesByID.report.pending = false;
  assertEquals(
    isFoldableIntervalRow(
      { ...group, direction: "outgoing" },
      state.repliesByID,
      undefined,
      { authoritativeState: "settled" },
    ),
    false,
  );
});

Deno.test("2.439: opaque state keys never change neutral settlement or waiting and decision fences", () => {
  for (
    const key of [
      "running",
      "unknown",
      "queued",
      "pending",
      "future-native-key",
    ]
  ) {
    const part = historicalContext(key).parts[0];
    if (part.kind !== "external" || !part.activity?.state) {
      throw new Error("Expected state");
    }
    for (const recovered of [false, true]) {
      for (
        const [facts, settled] of [
          [{ active: true, terminal: false }, recovered],
          [{ active: true, terminal: null }, recovered],
          [{ active: null, terminal: null }, recovered],
          [{ active: false, terminal: null }, recovered],
          [{ active: false, terminal: false }, false],
          [{ active: false, terminal: true }, true],
        ] as const
      ) {
        part.activity.state.facts = facts;
        assertEquals(
          isHistoricalContextStateSettled(part, recovered),
          settled,
          key,
        );
      }
      // Forward-compatible external category, outside today's presentation union.
      const decision = {
        ...part,
        activity: {
          ...part.activity,
          category: "decision",
          state: { key, label: key, facts: { active: true, terminal: false } },
        },
      } as unknown as Part;
      assertEquals(
        isHistoricalContextStateSettled(decision, recovered),
        false,
        key,
      );
    }
  }
});

Deno.test("2.439: follow-up settles only delivered historical snapshots, never pending, queued or outgoing records", () => {
  for (const key of ["running", "unknown"]) {
    const report = historicalContext(key);
    const following = assistant("a", 100);
    following.parts.push({
      id: "a:text",
      kind: "text",
      synthetic: false,
      blocks: [{ b: "paragraph", inline: [{ i: "text", text: "Continue" }] }],
    });
    const projection = createTranscriptProjection();
    projection.reset([report, following]);
    const state = projection.state;
    const group = state.records.groups["activity:report"];
    assertEquals(isFoldableIntervalRow(group, state.repliesByID), false);
    assertEquals(
      isFoldableIntervalRow(group, state.repliesByID, undefined, {
        recoveredByFollowUp: true,
      }),
      true,
    );
    assertEquals(state.turnPathCollapse.keys, ["reply:a"]);
    const stops = state.turnPathCollapse.leadingWork.get("reply:a")!.stops;
    assertEquals(stops[0].executionState, "completed");
    assertEquals(
      projectIntervalStops(group, state.repliesByID)[0].executionState,
      "live",
    );

    for (
      const fence of [
        "pending",
        "queued",
        "permission",
        "question",
        "outgoing",
        "reply-pending",
        "run-running",
        "run-retrying",
      ]
    ) {
      const message = historicalContext(
        fence === "pending" || fence === "queued" ? fence : key,
        fence === "permission" || fence === "question" ? fence : "subagent",
      );
      if (fence === "outgoing") {
        const part = message.parts[0];
        if (part.kind !== "external" || !part.activity) {
          throw new Error("Expected activity");
        }
        part.activity.direction = "outgoing";
      }
      const fenced = createTranscriptProjection();
      fenced.reset([message, following]);
      const replies = { ...fenced.state.repliesByID };
      if (fence === "reply-pending") {
        replies.report = { ...replies.report, pending: true };
      }
      if (fence.startsWith("run-")) {
        replies.report = {
          ...replies.report,
          runStatus: fence === "run-running"
            ? { turnID: "turn", at: 1, state: "running" }
            : {
              turnID: "turn",
              at: 1,
              state: "retrying",
              attempt: 1,
              cause: "Retry",
            },
        };
      }
      const collapse = projectTurnPathCollapse({
        keys: fenced.state.records.keys,
        groups: fenced.state.records.groups,
        replies,
      });
      assertEquals(collapse.leadingWork.size, 0, `${key}:${fence}`);
      assertEquals(collapse.folds.size, 0, `${key}:${fence}`);
      assertEquals(
        collapse.keys.includes("activity:report"),
        true,
        `${key}:${fence}`,
      );
    }
  }
});

Deno.test("2.420: shouldFoldCompletedStretch includes singleton work but excludes completion-only stretches", () => {
  assertEquals(shouldFoldCompletedStretch([]), false);
  assertEquals(
    shouldFoldCompletedStretch([{ kind: "event", completion: true }]),
    false,
  );
  assertEquals(shouldFoldCompletedStretch([{ kind: "tool-shell" }]), true);
  assertEquals(
    shouldFoldCompletedStretch([
      { kind: "tool-shell" },
      { kind: "event", completion: true },
    ]),
    true,
  );
  assertEquals(
    shouldFoldCompletedStretch([{ kind: "tool-shell", occurrenceCount: 3 }]),
    true,
  );
});

Deno.test("2.431: only one ungrouped finish or event skips the completed work fold", () => {
  assertEquals(isStandaloneSingleEvent([]), false);
  assertEquals(
    isStandaloneSingleEvent([{ kind: "event", completion: true }]),
    false,
  );
  assertEquals(isStandaloneSingleEvent([{ kind: "tool-shell" }]), false);
  for (const kind of ["finish", "event"] as const) {
    const event = { id: "event", kind };
    assertEquals(isStandaloneSingleEvent([event]), true);
    assertEquals(
      isStandaloneSingleEvent([event, { kind: "end", completion: true }]),
      true,
    );
    assertEquals(shouldFoldCompletedStretch([event]), false);
    for (const settled of [false, true]) {
      assertEquals(
        partitionProgressiveTurnSteps([event], settled).segments,
        [{ kind: "visible", stops: [event] }],
      );
    }
    for (
      const stretch of [
        [event, { kind: "tool-shell" as const }],
        [event, { kind: "finish" as const }],
        [event, { kind: "event" as const }],
        [{ ...event, occurrenceCount: 2 }],
        [{
          ...event,
          records: [
            {
              messageID: "a",
              time: 0,
              part: { id: "a", kind: "unknown" as const, label: "A" },
            },
            {
              messageID: "b",
              time: 1,
              part: { id: "b", kind: "unknown" as const, label: "B" },
            },
          ],
        }],
      ]
    ) {
      assertEquals(isStandaloneSingleEvent(stretch), false);
      assertEquals(shouldFoldCompletedStretch(stretch), true);
    }
  }
});

Deno.test("2.427: completed singleton stretches fold around breakouts in live and settled turns", () => {
  const completed = { id: "done", kind: "tool-shell" as const };
  assertEquals(
    partitionProgressiveTurnSteps([completed], false, "owner").segments,
    [{ kind: "fold", key: "owner", stops: [completed] }],
  );
  for (
    const breakout of [
      { id: "live", kind: "tool-shell", executionState: "live" },
      { id: "failed", kind: "tool-shell", executionState: "failed" },
      { id: "error", kind: "error" },
      { id: "pending", kind: "permission-pending", executionState: "live" },
      { id: "rejected", kind: "permission-rejected" },
      {
        id: "skill",
        kind: "skill",
        skill: { name: "skill", status: "pending", text: "" },
        executionState: "live",
      },
    ] as const
  ) {
    const trailing = { ...completed, id: "trailing" };
    for (const settled of [false, true]) {
      assertEquals(
        partitionProgressiveTurnSteps(
          [completed, breakout, trailing],
          settled,
          "owner",
        ).segments,
        [
          { kind: "fold", key: "owner", stops: [completed] },
          { kind: "visible", stops: [breakout] },
          {
            kind: "fold",
            key: `owner:after:${breakout.id}`,
            stops: [trailing],
          },
        ],
      );
    }
  }
});

function toolIconCalls(): ToolCall[] {
  const base = { callID: "call", status: "completed", time: {} } as const;
  return [
    { ...base, tool: "bash", command: "git status", output: "" },
    { ...base, tool: "read", path: "alpha.ts", loaded: [] },
    { ...base, tool: "edit", path: "beta.ts", files: [], diagnostics: [] },
    {
      ...base,
      tool: "write",
      path: "gamma.ts",
      content: "",
      diagnostics: [],
    },
    { ...base, tool: "patch", files: [] },
    { ...base, tool: "search", mode: "grep", pattern: "hello" },
    { ...base, tool: "websearch", query: "documentation" },
    { ...base, tool: "fetch", url: "https://example.com" },
    { ...base, tool: "task", description: "Review source" },
    { ...base, tool: "todo", items: [] },
    { ...base, tool: "question", questions: [] },
    { ...base, tool: "skill", name: "otk-vm" },
    // Native names must not override the neutral external category.
    { ...base, tool: "external", name: "bash", summary: "native operation" },
  ];
}

Deno.test("2.417: toolCallTurnPathKind maps every neutral category and keeps unknown tools generic", () => {
  const calls = toolIconCalls();
  assertEquals(calls.map(toolCallTurnPathKind), [
    "tool-shell",
    "tool-read",
    "tool-edit",
    "tool-edit",
    "tool-edit",
    "tool-search",
    "tool-search",
    "tool-fetch",
    "tool-delegate",
    "tool-todo",
    "tool-question",
    "skill",
    "tool",
  ]);
  assertEquals(
    toolCallTurnPathKind(
      { tool: "future" } as unknown as Pick<ToolCall, "tool">,
    ),
    "tool",
  );
});

Deno.test("2.417: isToolTurnPathKind admits tools but not other spine kinds", () => {
  for (const kind of toolIconCalls().map(toolCallTurnPathKind)) {
    assertEquals(isToolTurnPathKind(kind), kind !== "skill", kind);
  }
  for (
    const kind of [
      "reply",
      "skill",
      "permission-allowed",
      "permission-rejected",
      "permission-pending",
      "error",
      "finish",
      "event",
      "end",
    ] satisfies TurnPathKind[]
  ) {
    assertEquals(isToolTurnPathKind(kind), false, kind);
  }
});

Deno.test("2.417: workRunTurnPathKind resolves homogeneous runs, delegation and missing or mixed parts", () => {
  const parts = new Map<string, Part>(
    toolIconCalls().map((call) => [
      call.tool,
      { id: call.tool, kind: "tool", call },
    ]),
  );
  parts.set("text", { id: "text", kind: "text", blocks: [], synthetic: false });
  const run = { lane: "action", partIDs: [] } as const;
  assertEquals(workRunTurnPathKind(run), "tool");
  assertEquals(
    workRunTurnPathKind({ ...run, partIDs: ["missing", "text"] }, parts),
    "tool",
  );
  assertEquals(
    workRunTurnPathKind({ ...run, partIDs: ["bash"] }),
    "tool",
  );
  for (const call of toolIconCalls()) {
    const member = { ...run, partIDs: ["missing", "text", call.tool] };
    assertEquals(
      workRunTurnPathKind(member, parts),
      toolCallTurnPathKind(call),
    );
    assertEquals(
      turnPathRunStop("reply", {
        ...member,
        key: "run",
        label: call.tool,
        failed: false,
        partIDs: [call.tool],
      }, parts).kind,
      toolCallTurnPathKind(call),
    );
  }
  assertEquals(
    workRunTurnPathKind({ ...run, partIDs: ["edit", "write", "patch"] }, parts),
    "tool-edit",
  );
  assertEquals(
    workRunTurnPathKind({ ...run, partIDs: ["search", "websearch"] }, parts),
    "tool-search",
  );
  assertEquals(
    workRunTurnPathKind({ ...run, partIDs: ["bash", "read"] }, parts),
    "tool",
  );
  assertEquals(
    workRunTurnPathKind({ ...run, partIDs: ["skill", "read"] }, parts),
    "tool",
  );
  assertEquals(
    workRunTurnPathKind(
      { ...run, lane: "delegation", partIDs: ["read"] },
      parts,
    ),
    "tool-delegate",
  );
  assertEquals(
    workRunTurnPathKind({ ...run, child: "child", partIDs: ["bash"] }, parts),
    "tool-delegate",
  );
});

Deno.test("2.417: specific categories preserve rich details, durations and multi-turn badge tooltips", () => {
  const parts: Part[] = toolIconCalls().map((call) => ({
    id: call.tool,
    kind: "tool",
    call,
  }));
  const facts = summarizeReplyCollapseFacts([{ messageID: "m", parts }]);
  const badges = aggregateTurnPathBadges(facts.stops);
  assertEquals(badges.map(({ kind, count, label }) => [kind, count, label]), [
    ["skill", 1, "1 skill load"],
    ["tool-shell", 1, "1 shell command"],
    ["tool-edit", 3, "3 file edits"],
    ["tool-read", 1, "1 file read"],
    ["tool-search", 2, "2 searches"],
    ["tool-fetch", 1, "1 web fetch"],
    ["tool-delegate", 1, "1 subagent"],
    ["tool-todo", 1, "1 task update"],
    ["tool-question", 1, "1 question"],
    ["tool", 1, "1 tool call"],
  ]);
  assertEquals(badges.map(({ details }) => details), [
    ["otk-vm"],
    ["Run git status"],
    ["Edit beta.ts", "Write gamma.ts", "Patch"],
    ["Read alpha.ts"],
    ["Search hello", "Web search documentation"],
    ["Fetch https://example.com"],
    ["Review source"],
    ["0 tasks"],
    ["Question"],
    ["bash native operation"],
  ]);
  for (const badge of badges) {
    assertEquals(
      badge.tooltip,
      [badge.label, ...badge.details.map((detail) => `- ${detail}`)].join("\n"),
    );
    if (!isToolTurnPathKind(badge.kind)) continue;
    assertEquals(
      collectTurnPathBadgeDetails({
        kind: badge.kind,
        toolDetails: [
          { id: "a", heading: "First operation" },
          { id: "b", input: { label: "Input", text: "Second operation" } },
        ],
      }),
      ["First operation", "Second operation"],
    );
    assertEquals(
      sumTurnStepDuration([
        { kind: badge.kind, durationMs: 100 },
        { kind: "permission-allowed" },
        { kind: badge.kind, durationMs: 200 },
      ]),
      300,
    );
    assertEquals(
      sumTurnStepDuration([
        { kind: badge.kind, durationMs: 100 },
        { kind: badge.kind },
      ]),
      undefined,
    );
  }
});

Deno.test("2.416: unknown zero creation times never extend collapsed timing to the Unix epoch", () => {
  const start = Date.parse("2026-12-29T13:29:00-08:00");
  const records = [
    {
      messageID: "unknown",
      time: 0,
      part: { kind: "meta" as const, id: "unknown" },
    },
    {
      messageID: "first",
      time: start,
      part: { kind: "meta" as const, id: "first" },
    },
    {
      messageID: "last",
      time: start + 4000,
      part: { kind: "meta" as const, id: "last" },
    },
  ];
  assertEquals(
    summarizeTurnStepTiming([{ kind: "event", records }]),
    { startedAt: start, durationMs: 4000 },
  );
  assertEquals(
    summarizeTurnStepTiming([{
      kind: "event",
      startedAt: 0,
      records: records.slice(1),
    }]),
    { startedAt: start, durationMs: 4000 },
  );
  assertEquals(
    summarizeTurnStepTiming([{
      kind: "event",
      startedAt: 0,
      records: [records[0]],
    }]),
    { startedAt: undefined, durationMs: undefined },
  );
  assertEquals(
    summarizeTurnStepTiming([{ kind: "tool", startedAt: 0, durationMs: 500 }]),
    { startedAt: undefined, durationMs: 500 },
  );
});

Deno.test("2.416: collapsed timing includes all coalesced event record timestamps", () => {
  const records = [
    {
      messageID: "first",
      time: 1000,
      part: { kind: "meta" as const, id: "first" },
    },
    {
      messageID: "last",
      time: 5000,
      part: { kind: "meta" as const, id: "last" },
    },
  ];
  for (const startedAt of [undefined, 1000]) {
    assertEquals(
      summarizeTurnStepTiming([{ kind: "event", startedAt, records }]),
      { startedAt: 1000, durationMs: 4000 },
    );
  }
  assertEquals(
    summarizeTurnStepTiming([{ kind: "event", records, completion: true }]),
    { startedAt: undefined, durationMs: undefined },
  );
});

Deno.test("2.416: collapsed timing spans model gaps and untimed failures without counting completions", () => {
  assertEquals(
    summarizeTurnStepTiming([
      { kind: "tool", startedAt: 1000, durationMs: 400 },
      { kind: "error", startedAt: 3000 },
      { kind: "permission-allowed", startedAt: 4000 },
      { kind: "tool", startedAt: 5000, durationMs: 1000 },
      { kind: "event", startedAt: 10000, durationMs: 9999, completion: true },
    ]),
    { startedAt: 1000, durationMs: 5000 },
  );
});

Deno.test("2.416: collapsed timing measures parallel stops by wall clock rather than duration sum", () => {
  assertEquals(
    summarizeTurnStepTiming([
      { kind: "tool", startedAt: 1000, durationMs: 2000 },
      { kind: "tool", startedAt: 1500, durationMs: 2000 },
    ]),
    { startedAt: 1000, durationMs: 2500 },
  );
  assertEquals(
    summarizeTurnStepTiming([
      { kind: "tool", startedAt: 1000, durationMs: 1800 },
    ]),
    { startedAt: 1000, durationMs: 1800 },
  );
});

Deno.test("2.416: collapsed timing uses known durations only when timestamps are absent", () => {
  assertEquals(
    summarizeTurnStepTiming([
      { kind: "tool", durationMs: 400 },
      { kind: "error" },
      { kind: "permission-allowed" },
      { kind: "tool", durationMs: 600 },
    ]),
    { startedAt: undefined, durationMs: 1000 },
  );
  assertEquals(summarizeTurnStepTiming([]), {
    startedAt: undefined,
    durationMs: undefined,
  });
  assertEquals(
    summarizeTurnStepTiming([
      { kind: "tool", startedAt: NaN, durationMs: -1 },
      { kind: "error", startedAt: Infinity, durationMs: Infinity },
    ]),
    { startedAt: undefined, durationMs: undefined },
  );
});

Deno.test("2.416: collapsed timing distinguishes unmeasured instants from known zero duration", () => {
  assertEquals(
    summarizeTurnStepTiming([
      { kind: "event", startedAt: 1000 },
      { kind: "error", startedAt: 1000 },
    ]),
    { startedAt: 1000, durationMs: undefined },
  );
  assertEquals(
    summarizeTurnStepTiming([
      { kind: "event", startedAt: 1000 },
      { kind: "error", startedAt: 2000 },
    ]),
    { startedAt: 1000, durationMs: 1000 },
  );
  assertEquals(
    summarizeTurnStepTiming([
      { kind: "tool", startedAt: 1000, durationMs: 0 },
    ]),
    { startedAt: 1000, durationMs: 0 },
  );
});

Deno.test("2.423: fold duration tooltip shares duration-only hover timing", () => {
  assertEquals(
    formatFoldHoverDuration(125200),
    "2m 5.2s",
  );
  assertEquals(
    formatFoldDurationTooltip("4 steps", 104100),
    "4 steps - 1m 44.1s",
  );
  assertEquals(formatFoldHoverDuration(0), "0s");
  for (const duration of [undefined, -1, NaN, Infinity, -Infinity]) {
    assertEquals(formatFoldHoverDuration(duration), undefined);
    assertEquals(
      formatFoldDurationTooltip("4 steps", duration),
      "4 steps - Time unknown",
    );
  }
});

Deno.test("2.416: silent folds expose the earliest finite turn start regardless of row order", () => {
  const projection = createTranscriptProjection();
  projection.reset([assistant("a", 3000), assistant("b", 1000)]);
  const fold = projectTurnPathCollapse({
    keys: ["reply:a", "reply:b"],
    groups: {},
    replies: projection.state.repliesByID,
  }).folds.get("silent-turns:reply:a");
  assertEquals(fold?.startedAt, 1000);
});

function assistant(
  id: string,
  created: number,
  status: ToolCall["status"] = "completed",
): AssistantMessage {
  return {
    id,
    role: "assistant",
    sessionID: "s",
    agent: "build",
    model: { provider: "fixture", model: "scripted" },
    tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created, completed: created + 50 },
    cost: 0,
    interrupted: false,
    parts: [{
      id: `${id}:read`,
      kind: "tool",
      call: {
        tool: "read",
        callID: `${id}:read`,
        status,
        path: id,
        loaded: [],
        time: { start: created, end: created + 10 },
      },
    }],
  };
}

Deno.test("settled turn-path collapse is published with transcript records before any view mounts", () => {
  const projection = createTranscriptProjection();
  const first = assistant("first", 1);
  const second = assistant("second", 100);
  const projectedKeys = () => projection.state.turnPathCollapse.keys;
  projection.reset([first, second]);
  assertEquals(projectedKeys(), ["silent-turns:reply:first"]);
  assertEquals(
    projection.state.turnPathCollapse.settledReplies,
    new Set([
      "reply:first",
      "reply:second",
    ]),
  );

  projection.apply({
    op: "message.upsert",
    message: assistant("second", 100, "running"),
  });
  // Raw running parts cannot reopen completed headers. The shell's cut owns live.
  assertEquals(projectedKeys(), ["silent-turns:reply:first"]);
  const live = overlayTurnPathCollapse(projection.state.turnPathCollapse, {
    authoritativeActivity: { state: "running", liveReplyKey: "reply:second" },
  });
  assertEquals(live.keys, ["reply:second"]);
  assertEquals(
    live.leadingWork.get("reply:second")?.rowKeys,
    ["reply:first"],
  );

  projection.apply({ op: "message.upsert", message: second });
  assertEquals(projectedKeys(), ["silent-turns:reply:first"]);
  projection.apply({ op: "message.remove", messageID: first.id });
  assertEquals(projectedKeys(), ["silent-turns:reply:second"]);
});

Deno.test("2.427: settled questions stay visible while preceding silent work joins their pre-reply fold", () => {
  const projection = createTranscriptProjection();
  const question = assistant("question", 400);
  question.parts = [{
    id: "question:part",
    kind: "tool",
    call: {
      tool: "question",
      callID: "q1",
      status: "completed",
      time: { start: 410, end: 420 },
      questions: [{ text: "Continue?", options: [], answer: ["Yes"] }],
    },
  }];
  projection.reset([
    assistant("a", 1),
    assistant("b", 100),
    assistant("c", 200),
    question,
  ]);

  const { repliesByID, turnPathCollapse } = projection.state;
  assertEquals(isCollapsibleSilentTurn(repliesByID["reply:question"]), false);
  assertEquals(turnPathCollapse.keys, [
    "reply:question",
  ]);
  assertEquals(
    turnPathCollapse.leadingWork.get("reply:question")?.rowKeys,
    ["reply:a", "reply:b", "reply:c"],
  );
});

Deno.test("turn-path overlay reuses its base unless an override protects a folded row", () => {
  const projection = createTranscriptProjection();
  projection.reset([
    assistant("a", 1),
    assistant("b", 100),
    assistant("c", 200),
  ]);
  const base = projection.state.turnPathCollapse;
  assertStrictEquals(overlayTurnPathCollapse(base, {}), base);
  assertStrictEquals(
    overlayTurnPathCollapse(base, {
      progressID: "unrelated",
      recovery: () => false,
    }),
    base,
  );
  for (
    const overrides of [
      { confirmationID: "b" },
      { progressID: "b" },
      { recovery: (reply: { firstID: string }) => reply.firstID === "b" },
      { revertKey: "reply:b" },
    ]
  ) {
    const shown = overlayTurnPathCollapse(base, overrides);
    // 2.427: singleton stretches on either side still fold.
    assertEquals(shown.keys, [
      "silent-turns:reply:a",
      "reply:b",
      "silent-turns:reply:c",
    ]);
    assertEquals(shown.settledReplies.has("reply:b"), false);
    assertEquals(base.keys, ["silent-turns:reply:a"]);
  }
  assertEquals(
    overlayTurnPathCollapse(base, {
      revertKey: "revert:x",
      revertKeys: ["reply:a", "reply:b", "revert:x", "reply:c"],
    }).keys,
    ["silent-turns:reply:a", "revert:x", "silent-turns:reply:c"],
  );
});

Deno.test("2.412: collectTurnPathBadgeDetails extracts concise labels across skills, tools, permissions, events, and errors", () => {
  assertEquals(
    collectTurnPathBadgeDetails({
      kind: "skill",
      skills: [
        { name: "otk-vm", text: "", status: "completed" },
        { name: "git-commit-hygiene", text: "", status: "completed" },
      ],
    }),
    ["otk-vm", "git-commit-hygiene"],
  );
  assertEquals(
    collectTurnPathBadgeDetails({
      kind: "tool",
      label: "Read 2 files (2)",
      toolDetails: [
        { id: "c1", input: { label: "Path", text: "packages/ui/a.ts" } },
        { id: "c2", input: { label: "Path", text: "packages/ui/b.ts" } },
      ],
    }),
    ["packages/ui/a.ts", "packages/ui/b.ts"],
  );
  assertEquals(
    collectTurnPathBadgeDetails({
      kind: "tool",
      label: "Run deno test",
    }),
    ["Run deno test"],
  );
  assertEquals(
    collectTurnPathBadgeDetails({
      kind: "permission-allowed",
      records: [{
        messageID: "p1",
        time: 100,
        part: {
          kind: "external",
          id: "p1:rec",
          name: "fixture/permission",
          activity: {
            kindLabel: "Permission",
            summary: {
              kind: "permission",
              noun: "permission",
              plural: "permissions",
            },
            title: "Permission once",
            detail: "external_directory",
            layout: "row",
            category: "record",
            tone: "normal",
            parameters: [{
              key: "patterns",
              label: "patterns",
              value: "/home/user/Documents/otk/*",
            }],
          },
        },
      }],
    }),
    ["external_directory: /home/user/Documents/otk/*"],
  );
  assertEquals(
    collectTurnPathBadgeDetails({
      kind: "error",
      label: "Run checks",
      detail: "Run checks - Exited with code 7",
    }),
    ["Run checks - Exited with code 7"],
  );
  assertEquals(
    collectTurnPathBadgeDetails({
      kind: "error",
      label: "Run grep",
      detail: "Exit code 1: no matches\nFull diagnostic output.",
    }),
    ["Run grep - Exit code 1: no matches Full diagnostic output."],
  );
  assertEquals(
    collectTurnPathBadgeDetails({ kind: "error", label: "Run checks" }),
    ["Run checks"],
  );
  assertEquals(
    collectTurnPathBadgeDetails({ kind: "error", preview: "Failure preview" }),
    ["Failure preview"],
  );
  assertEquals(
    collectTurnPathBadgeDetails({
      kind: "event",
      label: "System · Instructions updated",
    }),
    ["System · Instructions updated"],
  );
  assertEquals(
    collectTurnPathBadgeDetails({
      kind: "finish",
      label: "General finished",
      preview: "General finished - Audited tests",
    }),
    ["General finished - Audited tests"],
  );
  assertEquals(
    collectTurnPathBadgeDetails({
      kind: "event",
      label: "Completion footer",
      completion: true,
    }),
    [],
  );
});

Deno.test("2.412: formatTurnPathBadgeTooltip deduplicates repeated items, bounds output, and falls back cleanly", () => {
  assertEquals(formatTurnPathBadgeTooltip("2 tool stops", []), "2 tool stops");
  assertEquals(
    formatTurnPathBadgeTooltip("3 tool stops", [
      "Read notes.txt",
      "Run git status",
      "Read notes.txt",
    ]),
    "3 tool stops\n- Read notes.txt (2)\n- Run git status",
  );
  assertEquals(
    formatTurnPathBadgeTooltip(
      "10 tool stops",
      Array.from({ length: 10 }, (_, i) => `Step ${i + 1}`),
      3,
    ),
    "10 tool stops\n- Step 1\n- Step 2\n- Step 3\n+7 more",
  );
});

Deno.test("2.412: formatFoldDurationTooltip formats known elapsed durations and unknown fallback", () => {
  assertEquals(formatFoldDurationTooltip("4 steps", 0), "4 steps - 0s");
  assertEquals(formatFoldDurationTooltip("4 steps", 1800), "4 steps - 1.8s");
  assertEquals(
    formatFoldDurationTooltip("3 silent turns", 65_000),
    "3 silent turns - 1m 5s",
  );
  assertEquals(
    formatFoldDurationTooltip("2 steps", undefined),
    "2 steps - Time unknown",
  );
  assertEquals(
    formatFoldDurationTooltip("2 steps", Number.NaN),
    "2 steps - Time unknown",
  );
});

Deno.test("2.412: sumTurnStepDuration keeps real combined tool duration across mid-turn permissions and events", () => {
  assertEquals(
    sumTurnStepDuration([
      { kind: "tool", durationMs: 400 },
      { kind: "permission-allowed" },
      { kind: "event" },
      { kind: "skill", durationMs: 250 },
      { kind: "tool", durationMs: 350 },
      { kind: "event", durationMs: 9999, completion: true },
    ]),
    1000,
  );
  // Missing duration on a timed tool/skill/error step stays honest (unknown).
  assertEquals(
    sumTurnStepDuration([
      { kind: "tool", durationMs: 400 },
      { kind: "tool" },
    ]),
    undefined,
  );
  // Coalesced permission with measured span contributes when present.
  assertEquals(
    sumTurnStepDuration([
      { kind: "permission-allowed", durationMs: 1500 },
      { kind: "event" },
    ]),
    1500,
  );
  // Purely instantaneous stops with no measured duration stay unknown.
  assertEquals(
    sumTurnStepDuration([
      { kind: "permission-allowed" },
      { kind: "event" },
    ]),
    undefined,
  );
});

Deno.test("2.412: multi-turn silent folds populate detailed tooltips on summary badges", () => {
  const projection = createTranscriptProjection();
  projection.reset([
    assistant("alpha.ts", 1),
    assistant("beta.ts", 100),
  ]);
  const fold = projection.state.turnPathCollapse.folds.get(
    "silent-turns:reply:alpha.ts",
  )!;
  assertEquals(fold.badges, [{
    kind: "tool-read",
    count: 2,
    label: "2 file reads",
    details: ["Read alpha.ts", "Read beta.ts"],
    tooltip: "2 file reads\n- Read alpha.ts\n- Read beta.ts",
  }]);
  const aggregated = aggregateTurnPathBadges([
    { kind: "tool", label: "Read alpha.ts" },
    { kind: "tool", label: "Read alpha.ts" },
  ]);
  assertEquals(aggregated[0].details, ["Read alpha.ts (2)"]);
  assertEquals(aggregated[0].tooltip, "2 tool calls\n- Read alpha.ts (2)");
});
