// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type ActivityGroup,
  aggregateTurnPathBadges,
  createTranscriptProjection,
  formatFoldDurationTooltip,
  formatFoldHoverDuration,
  isCollapsibleSilentTurn,
  isFoldableIntervalRow,
  isReplyTurnSettled,
  isStopFoldBreakout,
  overlayTurnPathCollapse,
  partitionProgressiveTurnSteps,
  projectReplyTurnPath,
  projectTurnPathCollapse,
  resolveTranscriptAnchor,
  shouldCompactTurnSteps,
  shouldShowEmptyProsePlaceholder,
  shouldShowReplyRow,
  silentTurnFoldLabel,
  silentTurnFoldRowKeys,
  silentTurnOwnUsage,
  stepFoldLabel,
  type TranscriptReply,
  turnPathStopCount,
} from "@otk/client";
import type {
  AssistantMessage,
  ContextMessage,
  Message,
  Part,
} from "@otk/protocol";
import { workRuns } from "../components/work-log.ts";
import { unknownPartPresentation } from "../components/parts/unknown-part.ts";
import {
  turnPathRowConnectionsByKey,
  type TurnPathStop,
} from "../components/turn-path.ts";
function reply(id: string, parts: Part[] = []): TranscriptReply {
  return {
    key: id,
    firstID: id,
    lastID: id,
    messageIDs: [id],
    segments: [{ messageID: id, parts }],
    message: {
      id,
      sessionID: "s",
      role: "assistant",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created: 1, completed: 1001 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts,
    },
    revision: 1,
  };
}

const action: Part = {
  kind: "tool",
  id: "read",
  call: {
    tool: "read",
    callID: "read",
    status: "completed",
    path: "notes.txt",
    loaded: [],
    time: { start: 0, end: 1 },
  },
};

Deno.test("2.423: fold summaries expose elapsed-only hover labels", async () => {
  const { summarizeTurnStepStops } = await import(
    "../components/turn-path-collapse.ts"
  );
  const summary = summarizeTurnStepStops([
    {
      kind: "tool-search",
      label: "Search",
      startedAt: 1_700_000_000_000,
      durationMs: 125200,
    },
  ]);
  assertEquals(formatFoldHoverDuration(summary.durationMs), "2m 5.2s");
  assertEquals(
    formatFoldDurationTooltip(stepFoldLabel(summary.count), summary.durationMs),
    "1 step - 2m 5.2s",
  );
});

Deno.test("2.417: shell, delegation and todo yield three distinct badges in single-turn and multi-turn folds", async () => {
  const { summarizeTurnStepStops } = await import(
    "../components/turn-path-collapse.ts"
  );
  const parts: Part[] = [
    {
      id: "bash",
      kind: "tool",
      call: {
        tool: "bash",
        callID: "bash",
        status: "completed",
        command: "git status",
        output: "",
        time: { start: 1000, end: 1010 },
      },
    },
    {
      id: "task",
      kind: "tool",
      call: {
        tool: "task",
        callID: "task",
        status: "completed",
        description: "Review source",
        time: { start: 1010, end: 1020 },
      },
    },
    {
      id: "todo",
      kind: "tool",
      call: {
        tool: "todo",
        callID: "todo",
        status: "completed",
        items: [],
        time: { start: 1020, end: 1030 },
      },
    },
  ];
  const path = projectReplyTurnPath({
    ownerID: "a",
    segments: [{ messageID: "a", parts }],
    runs: parts.map((part) => ({
      key: part.id,
      lane: "action" as const,
      label: part.id,
      partIDs: [part.id],
      failed: false,
    })),
  });
  const stepSummary = summarizeTurnStepStops(path.before);
  assertEquals(stepSummary.count, 3);
  assertEquals(stepSummary.durationMs, 30);
  assertEquals(
    stepSummary.badges.map((
      { kind, count, details },
    ) => [kind, count, details]),
    [
      ["tool-shell", 1, ["bash"]],
      ["tool-delegate", 1, ["task"]],
      ["tool-todo", 1, ["todo"]],
    ],
  );
  const collapse = projectTurnPathCollapse({
    keys: ["a", "b"],
    replies: {
      a: reply("a", parts.slice(0, 2)),
      b: reply("b", parts.slice(2)),
    },
    groups: {},
  });
  const fold = collapse.folds.get("silent-turns:a")!;
  assertEquals(
    fold.badges.map(({ kind, count }) => [kind, count]),
    stepSummary.badges.map(({ kind, count }) => [kind, count]),
  );
  assertEquals(fold.badges.map(({ tooltip }) => tooltip), [
    "1 shell command\n- Run git status",
    "1 subagent\n- Review source",
    "1 task update\n- 0 tasks",
  ]);
});
const text: Part = {
  id: "text",
  kind: "text",
  synthetic: false,
  blocks: [{ b: "paragraph", inline: [{ i: "text", text: "Visible" }] }],
};

function permission(id: string, status: "once" | "pending" | "rejected") {
  const part: Part = {
    kind: "external",
    id: `${id}:decision`,
    name: "permission",
    activity: {
      kindLabel: "Permission",
      category: "record",
      summary: {
        kind: "permission",
        noun: "permission",
        plural: "permissions",
      },
      title: `Permission ${status}`,
      layout: "row",
      tone: "normal",
      state: {
        key: status,
        label: status,
        facts: {
          active: status === "pending",
          terminal: status !== "pending",
        },
      },
    },
  };
  const entry = reply(id, [part]);
  return {
    ...entry,
    message: {
      id,
      sessionID: "s",
      role: "context" as const,
      time: { created: 0 },
      parts: [part],
    },
  };
}

const interval: ActivityGroup = {
  key: "interval",
  members: ["p"],
  title: "Permission",
  interval: true,
  revision: 1,
};

Deno.test("2.420: altay.handover overlapping shells fold 1 + live + 3, then 5 under the same owner", async () => {
  const { summarizeTurnStepStops } = await import(
    "../components/turn-path-collapse.ts"
  );
  const owner = "reply:altay.handover:before";
  const shells: Part[] = [0, 1, 2].map((index) => ({
    id: `shell-${index}`,
    kind: "tool",
    call: {
      tool: "bash",
      callID: `shell-${index}`,
      status: index === 1 ? "running" : "completed",
      command: `echo shell-${index}`,
      output: "",
      time: {
        start: 1000 + index * 100,
        ...(index === 1 ? {} : { end: 1050 + index * 100 }),
      },
    },
  }));
  const segments = [
    { messageID: "shells", parts: shells },
    ...["permission-1", "permission-2"].map((id) =>
      permission(id, "once").segments[0]
    ),
  ];
  const runs = [
    ...shells.map((part, index) => ({
      key: part.id,
      lane: "action" as const,
      label: `Shell #${index}`,
      partIDs: [part.id],
      live: index === 1,
      failed: false,
    })),
    ...segments.slice(1).map((segment) => ({
      key: segment.messageID,
      lane: "action" as const,
      label: "Permission once",
      partIDs: segment.parts.map((part) => part.id),
      live: false,
      failed: false,
    })),
  ];
  const path = projectReplyTurnPath({
    ownerID: "reply:altay.handover",
    segments,
    runs,
  });
  assertEquals(
    path.before.map(({ kind, executionState, occurrenceCount }) => [
      kind,
      executionState,
      occurrenceCount,
    ]),
    [
      ["tool-shell", "completed", 1],
      ["tool-shell", "live", 1],
      ["tool-shell", "completed", 1],
      ["permission-allowed", "completed", 2],
    ],
  );
  const live = partitionProgressiveTurnSteps(path.before, false, owner);
  assertEquals(
    live.segments.map((segment) =>
      segment.kind === "fold"
        ? ["fold", segment.key, summarizeTurnStepStops(segment.stops).count]
        : ["visible", segment.stops.map((stop) => stop.label)]
    ),
    [
      ["fold", owner, 1],
      ["visible", ["Shell #1"]],
      ["fold", `${owner}:after:${path.before[1].id}`, 3],
    ],
  );
  const finishedShells = shells.map((part): Part =>
    part.kind === "tool"
      ? {
        ...part,
        call: {
          ...part.call,
          status: "completed",
          time: { ...part.call.time, end: 1400 },
        },
      }
      : part
  );
  const finished = projectReplyTurnPath({
    ownerID: "reply:altay.handover",
    segments: [
      { messageID: "shells", parts: finishedShells },
      ...segments.slice(1),
    ],
    runs: runs.map((run) => ({ ...run, live: false })),
  });
  // Finishing the overlapping shell merges the stretches even before the turn settles.
  for (const settled of [false, true]) {
    const result = partitionProgressiveTurnSteps(
      finished.before,
      settled,
      owner,
    );
    assertEquals(result.segments, [{
      kind: "fold",
      key: owner,
      stops: finished.before,
    }]);
    assertEquals(summarizeTurnStepStops(result.completedPrefix).count, 5);
    assertEquals(
      result.completedPrefix.flatMap((stop) =>
        stop.toolDetails?.map((d) => d.id) ?? []
      ),
      ["shell-0", "shell-1", "shell-2"],
    );
    assertEquals(
      result.completedPrefix.flatMap((stop) =>
        stop.records?.map((r) => r.messageID) ?? []
      ),
      ["permission-1", "permission-2"],
    );
  }
});

Deno.test("2.431: a standalone singleton milestone stays directly on the spine", () => {
  const milestone = contextRecord("subagent");
  const group = { ...interval, members: ["subagent"] };
  const projection = projectTurnPathCollapse({
    keys: ["interval"],
    groups: { interval: group },
    replies: { subagent: milestone },
  });
  assertEquals(projection.keys, ["interval"]);
  assertEquals(projection.compactedIntervals.size, 0);
  assertEquals(projection.folds.size, 0);
});

Deno.test("silent fold keys join the existing spine on both sides", () => {
  assertEquals(
    turnPathRowConnectionsByKey({
      keys: ["before", "silent-turns:a", "after"],
      rowKey: "silent-turns:a",
      groups: {},
      replies: {
        before: reply("before", [text]),
        after: reply("after", [text]),
      },
    }),
    { connectAbove: true, connectBelow: true },
  );
});

Deno.test("only settled replies that did work and have no prose are silent", () => {
  const settled = reply("a", [action]);
  assertEquals(isCollapsibleSilentTurn(settled), true);
  for (
    const excluded of [
      permission("p", "once"),
      reply("a", [action, text]),
      { ...settled, pending: true },
      reply("a", [{ ...action, call: { ...action.call, status: "running" } }]),
      reply("a"),
    ]
  ) {
    assertEquals(
      isCollapsibleSilentTurn(excluded),
      false,
      JSON.stringify(excluded),
    );
  }
  for (const state of ["running", "retrying", "failed"] as const) {
    const runStatus = {
      turnID: "a",
      at: 500,
      state,
      cause: "Retry failed",
      attempt: 1,
    };
    // A live run or a failed turn with a visible error card must never hide
    // inside an opaque silent-turns fold.
    assertEquals(
      isCollapsibleSilentTurn({ ...settled, runStatus }),
      false,
      state,
    );
  }
  if (settled.message.role !== "assistant") throw new Error("Expected a reply");
  const errored: TranscriptReply = {
    ...settled,
    message: {
      ...settled.message,
      error: {
        kind: "usage-limit",
        message: "The usage limit has been reached",
      },
    },
  };
  assertEquals(isCollapsibleSilentTurn(errored), false);
});

Deno.test("failed terminal turns settle for step compaction while staying outside silent folds", () => {
  const twoSteps = [
    action,
    {
      ...action,
      id: "read-2",
      call: { ...action.call, callID: "read-2" },
    },
  ];
  const base = reply("failed-turn", twoSteps);
  if (base.message.role !== "assistant") throw new Error("Expected a reply");
  const failedByStatus: TranscriptReply = {
    ...base,
    runStatus: {
      turnID: "failed-turn",
      at: 1001,
      state: "failed",
      cause: "The usage limit has been reached",
    },
  };
  const failedByMessageError: TranscriptReply = {
    ...base,
    key: "errored-turn",
    message: {
      ...base.message,
      error: {
        kind: "usage-limit",
        message: "The usage limit has been reached",
      },
    },
  };
  const stops = [{ kind: "tool" }, { kind: "tool" }] as const;

  for (const failed of [failedByStatus, failedByMessageError]) {
    assertEquals(isReplyTurnSettled(failed, false), true, failed.key);
    assertEquals(
      shouldCompactTurnSteps(isReplyTurnSettled(failed, false), stops),
      true,
      failed.key,
    );
    assertEquals(isCollapsibleSilentTurn(failed), false, failed.key);

    const projection = projectTurnPathCollapse({
      keys: ["s1", "s2", failed.key],
      groups: {},
      replies: {
        s1: reply("s1", [action]),
        s2: reply("s2", [action]),
        [failed.key]: failed,
      },
    });
    assertEquals(projection.settledReplies.has(failed.key), true, failed.key);
    assertEquals(projection.members.has(failed.key), false, failed.key);
    // 2.427: only prior work is absorbed; the stopping reply remains visible.
    assertEquals(projection.keys, [failed.key], failed.key);
    assertEquals(projection.leadingWork.get(failed.key)?.rowKeys, ["s1", "s2"]);
  }

  const liveStatuses: NonNullable<TranscriptReply["runStatus"]>[] = [
    { turnID: "running-turn", at: 1001, state: "running" },
    {
      turnID: "retrying-turn",
      at: 1001,
      state: "retrying",
      attempt: 2,
      cause: "Rate limited",
    },
  ];
  for (const runStatus of liveStatuses) {
    const liveReply: TranscriptReply = {
      ...base,
      key: runStatus.turnID,
      runStatus,
    };
    assertEquals(isReplyTurnSettled(liveReply, false), false, runStatus.state);
    assertEquals(
      shouldCompactTurnSteps(isReplyTurnSettled(liveReply, false), stops),
      false,
      runStatus.state,
    );
    assertEquals(isCollapsibleSilentTurn(liveReply), false, runStatus.state);
    const projection = projectTurnPathCollapse({
      keys: [liveReply.key],
      groups: {},
      replies: { [liveReply.key]: liveReply },
    });
    assertEquals(
      projection.settledReplies.has(liveReply.key),
      false,
      runStatus.state,
    );
  }
});

Deno.test("2.427: interval admission uses settled work rather than group child classification", () => {
  const p = permission("p", "once");
  assertEquals(isFoldableIntervalRow(interval, { p }), true);
  assertEquals(
    isFoldableIntervalRow(interval, {
      p: {
        ...p,
        runStatus: { turnID: "t", at: 1, state: "failed", cause: "Failed" },
      },
    }),
    true,
  );
  assertEquals(
    isFoldableIntervalRow(interval, {
      p: { ...p, runStatus: { turnID: "t", at: 1, state: "running" } },
    }),
    false,
  );
  assertEquals(
    isFoldableIntervalRow(interval, {
      p: {
        ...p,
        runStatus: {
          turnID: "t",
          at: 1,
          state: "retrying",
          attempt: 1,
          cause: "Retry",
        },
      },
    }),
    false,
  );
  assertEquals(
    isFoldableIntervalRow({ ...interval, breakouts: ["p"] }, { p }),
    true,
  );
  assertEquals(
    isFoldableIntervalRow(interval, { p: { ...p, pending: true } }),
    false,
  );
  for (const status of ["pending", "rejected"] as const) {
    assertEquals(
      isFoldableIntervalRow(interval, { p: permission("p", status) }),
      false,
    );
  }
  assertEquals(isFoldableIntervalRow(interval, {}), false);
});

Deno.test("2.427: fold projection absorbs leading work and folds standalone singletons", () => {
  const input = {
    keys: ["allow", "a", "b", "prose", "c", "pending", "d", "e", "tail"],
    groups: {
      allow: interval,
      pending: { ...interval, key: "pending", members: ["blocked"] },
    },
    replies: {
      p: permission("p", "once"),
      blocked: permission("blocked", "pending"),
      prose: reply("prose", [text]),
      ...Object.fromEntries(
        ["a", "b", "c", "d", "e", "tail"].map((
          id,
        ) => [id, reply(id, [action])]),
      ),
    },
  };
  const projection = projectTurnPathCollapse(input);
  assertEquals(projection.keys, [
    "prose",
    "silent-turns:c",
    "pending",
    "silent-turns:d",
  ]);
  const first = projection.leadingWork.get("prose")!;
  assertEquals(first.rowKeys, ["allow", "a", "b"]);
  assertEquals(projection.leadingOwners.get("allow"), "prose");
  assertEquals(
    aggregateTurnPathBadges(first.stops).map((
      { kind, count },
    ) => [kind, count]),
    [
      ["tool-read", 2],
      ["permission-allowed", 1],
    ],
  );
  assertEquals(
    projectTurnPathCollapse({ ...input, keys: ["allow", "a"] }).keys,
    ["silent-turns:a"],
  );
  assertEquals(
    projectTurnPathCollapse({
      ...input,
      keys: ["a", "b", "allow"],
    }).keys,
    ["silent-turns:a"],
  );
  assertEquals(
    projection.folds.get("silent-turns:d")?.turns.map((turn) => turn.key),
    ["d", "e", "tail"],
  );
});

Deno.test("settled mixed intervals with an event and a skill join silent folds", () => {
  const group = { ...interval, members: ["system", "skill"] };
  const replies = {
    system: contextRecord("system"),
    skill: contextRecord("skill"),
    a: reply("a", [action]),
    b: reply("b", [action]),
  };
  assertEquals(isFoldableIntervalRow(group, replies), true);
  const projection = projectTurnPathCollapse({
    keys: ["interval", "a", "b"],
    groups: { interval: group },
    replies,
  });
  assertEquals(projection.compactedIntervals.size, 0);
  const standalone = projectTurnPathCollapse({
    keys: ["interval", "a"],
    groups: { interval: group },
    replies,
  });
  assertEquals(standalone.compactedIntervals.size, 0);
  assertEquals(standalone.folds.get("silent-turns:a")?.rowKeys, [
    "interval",
    "a",
  ]);
  assertEquals(
    overlayTurnPathCollapse(standalone, {
      confirmationID: "skill",
    }).compactedIntervals.size,
    0,
  );
  assertEquals(projection.folds.get("silent-turns:a")?.badges, [
    {
      kind: "skill",
      count: 1,
      label: "1 skill load",
      details: ["skill"],
      tooltip: "1 skill load\n- skill",
    },
    {
      kind: "tool-read",
      count: 2,
      label: "2 file reads",
      details: ["Read notes.txt (2)"],
      tooltip: "2 file reads\n- Read notes.txt (2)",
    },
    {
      kind: "event",
      count: 1,
      label: "1 event",
      details: ["system"],
      tooltip: "1 event\n- system",
    },
  ]);
  assertEquals(
    isFoldableIntervalRow(group, {
      ...replies,
      system: { ...replies.system, pending: true },
    }),
    false,
  );
});

function contextRecord(kind: string): TranscriptReply {
  const part: Part = {
    kind: "external",
    id: `${kind}:record`,
    name: `fixture/${kind}`,
    activity: {
      kindLabel: kind,
      summary: { kind, noun: kind, plural: kind },
      title: kind,
      category: "record",
      layout: "row",
      tone: "normal",
    },
  };
  return {
    ...reply(kind, [part]),
    message: {
      id: kind,
      sessionID: "s",
      role: "context",
      time: { created: 0 },
      parts: [part],
    },
  };
}

Deno.test("five split replies sharing a turn contribute their own fold usage", () => {
  const keys = Array.from({ length: 5 }, (_, index) => `reply:prompt:${index}`);
  const replies = Object.fromEntries(keys.map((key, index) => {
    const entry = reply(`a${index}`, [action]);
    if (entry.message.role !== "assistant") throw new Error("Expected a reply");
    const cost = (index + 1) / 8;
    const time = { created: 1, completed: 201 + index * 100 };
    return [key, {
      ...entry,
      key,
      message: { ...entry.message, replyTo: "prompt", cost },
      segments: [{ ...entry.segments[0], time }],
    }];
  }));
  const fold = projectTurnPathCollapse({
    keys,
    replies,
    groups: {},
  }).folds.get(`silent-turns:${keys[0]}`)!;
  assertEquals(fold.turns.map(({ cost, durationMs }) => [cost, durationMs]), [
    [0.125, 200],
    [0.25, 300],
    [0.375, 400],
    [0.5, 500],
    [0.625, 600],
  ]);
  assertEquals([fold.cost, fold.durationMs], [1.875, 2000]);
});

Deno.test("silent turn usage sums segment durations and falls back to its own header", () => {
  const entry = reply("a");
  assertEquals(silentTurnOwnUsage(entry), { cost: 0, durationMs: 1000 });
  assertEquals(
    silentTurnOwnUsage({
      ...entry,
      segments: [
        { messageID: "a", parts: [], time: { created: 0, completed: 200 } },
        { messageID: "interval", parts: [] },
        { messageID: "b", parts: [], time: { created: 500, completed: 800 } },
      ],
    }),
    { cost: 0, durationMs: 500 },
  );
});

Deno.test("fold anchor resolves to the first real row and its message", () => {
  const keys = ["interval", "a", "b"];
  const projection = projectTurnPathCollapse({
    keys,
    groups: { interval },
    replies: {
      p: permission("p", "once"),
      a: reply("a", [action]),
      b: reply("b", [action]),
    },
  });
  const rowMessageIDs = (key: string) =>
    key === "interval" ? ["p"] : keys.includes(key) ? [key] : [];
  const fold = projection.folds.get("silent-turns:a");
  assertEquals(silentTurnFoldRowKeys(fold!), keys);
  const anchor = { key: "silent-turns:a", offset: 12 };
  assertEquals(resolveTranscriptAnchor(anchor, fold, rowMessageIDs), {
    key: "interval",
    offset: 12,
    messageID: "p",
  });
  assertEquals(
    resolveTranscriptAnchor({ key: "b", offset: 3 }, undefined, rowMessageIDs),
    { key: "b", offset: 3, messageID: "b" },
  );
  assertEquals(resolveTranscriptAnchor(anchor, undefined, rowMessageIDs), null);
});

Deno.test("stop badges count by kind in semantic order regardless of population", () => {
  assertEquals(
    aggregateTurnPathBadges([
      { kind: "end" },
      { kind: "finish" },
      { kind: "error" },
      ...Array.from({ length: 400 }, () => ({ kind: "tool" as const })),
      { kind: "reply" },
      { kind: "permission-pending" },
      { kind: "permission-rejected" },
      { kind: "permission-allowed" },
      { kind: "skill" },
    ]).map(({ kind, count, label }) => [kind, count, !!label]),
    [
      ["skill", 1, true],
      ["tool", 400, true],
      ["permission-allowed", 1, true],
      ["permission-rejected", 1, true],
      ["permission-pending", 1, true],
      ["error", 1, true],
      ["finish", 1, true],
    ],
  );
});

Deno.test("prose turn steps compact when settled with any non-completion stop", () => {
  const stops = [{ kind: "tool" }, { kind: "skill" }] as const;
  assertEquals(shouldCompactTurnSteps(true, stops), true);
  assertEquals(shouldCompactTurnSteps(false, stops), false);
  assertEquals(shouldCompactTurnSteps(true, []), false);
  assertEquals(shouldCompactTurnSteps(true, stops.slice(0, 1)), true);
  assertEquals(
    shouldCompactTurnSteps(true, [stops[0], {
      kind: "event",
      completion: true,
    }]),
    true,
  );
  assertEquals(
    shouldCompactTurnSteps(true, [{ kind: "event", completion: true }]),
    false,
  );
});

Deno.test("prose step summary counts projected stops, totals their own duration and reuses badges", async () => {
  const { summarizeTurnStepStops } = await import(
    "../components/turn-path-collapse.ts"
  );
  const stops: Pick<TurnPathStop, "kind" | "durationMs">[] = [
    { kind: "tool", durationMs: 900 },
    { kind: "skill", durationMs: 600 },
    { kind: "tool", durationMs: 0 },
    { kind: "tool", durationMs: 500 },
  ];
  const summary = summarizeTurnStepStops(stops);
  assertEquals(summary, {
    count: 4,
    startedAt: undefined,
    durationMs: 2000,
    badges: [
      {
        kind: "skill",
        count: 1,
        label: "1 skill load",
        details: [],
        tooltip: "1 skill load",
      },
      {
        kind: "tool",
        count: 3,
        label: "3 tool calls",
        details: [],
        tooltip: "3 tool calls",
      },
    ],
  });
  assertEquals(summarizeTurnStepStops([{ kind: "tool" }, ...stops]), {
    count: 5,
    startedAt: undefined,
    durationMs: 2000,
    badges: [
      summary.badges[0],
      {
        kind: "tool",
        count: 4,
        label: "4 tool calls",
        details: [],
        tooltip: "4 tool calls",
      },
    ],
  });
});

Deno.test("2.416: step summary passes earliest start and overall wall-clock timing through untimed stops", async () => {
  const { summarizeTurnStepStops } = await import(
    "../components/turn-path-collapse.ts"
  );
  const summary = summarizeTurnStepStops([
    { kind: "tool", startedAt: 1000, durationMs: 300 },
    { kind: "error", startedAt: 3000 },
    { kind: "permission-allowed", startedAt: 4000 },
    { kind: "tool", startedAt: 5000, durationMs: 700 },
    { kind: "event", startedAt: 10000, completion: true },
  ]);
  assertEquals(summary.count, 4);
  assertEquals(summary.startedAt, 1000);
  assertEquals(summary.durationMs, 4700);
  const coalesced = summarizeTurnStepStops([{
    kind: "event",
    startedAt: 1000,
    records: [
      { messageID: "a", time: 1000, part: { kind: "meta", id: "a" } },
      { messageID: "b", time: 5000, part: { kind: "meta", id: "b" } },
    ],
  }]);
  assertEquals(coalesced.startedAt, 1000);
  assertEquals(coalesced.durationMs, 4000);
});

Deno.test("coalesced skill rows count each skill toward the fold threshold and badges", async () => {
  const {
    summarizeTurnStepStops,
    turnPathStopCount,
  } = await import("../components/turn-path-collapse.ts");
  const skill = { name: "d", text: "", status: "completed" as const };
  const coalesced = {
    kind: "skill" as const,
    skills: ["a", "b", "c"].map((name) => ({ ...skill, name })),
    durationMs: 900,
  };
  const tool = { kind: "tool" as const, durationMs: 200 };
  assertEquals(
    summarizeTurnStepStops([
      coalesced,
      tool,
      tool,
      tool,
      { kind: "event", durationMs: 1000, completion: true },
      { kind: "skill", durationMs: 500 },
    ]),
    {
      count: 7,
      startedAt: undefined,
      durationMs: 2000,
      badges: [
        {
          kind: "skill",
          count: 4,
          label: "4 skill loads",
          details: ["a", "b", "c"],
          tooltip: "4 skill loads\n- a\n- b\n- c",
        },
        {
          kind: "tool",
          count: 3,
          label: "3 tool calls",
          details: [],
          tooltip: "3 tool calls",
        },
      ],
    },
  );
  assertEquals(
    shouldCompactTurnSteps(true, [coalesced]),
    true,
  );
  assertEquals(turnPathStopCount(coalesced), 3);
  assertEquals(turnPathStopCount(tool), 1);
});

Deno.test("fold labels retain the spoken units for accessible names and tooltips", () => {
  assertEquals(silentTurnFoldLabel(1), "1 silent turn");
  assertEquals(silentTurnFoldLabel(4), "4 silent turns");
  assertEquals(stepFoldLabel(1), "1 step");
  assertEquals(stepFoldLabel(3), "3 steps");
});

Deno.test("2.408: turnPathStopCount counts underlying occurrences across coalesced tools, permissions, and skills", () => {
  assertEquals(
    turnPathStopCount({ kind: "tool", occurrenceCount: 2 }),
    2,
  );
  assertEquals(
    turnPathStopCount({
      kind: "permission-allowed",
      records: [
        { messageID: "p1", time: 1, part: { kind: "meta", id: "1" } },
        { messageID: "p2", time: 2, part: { kind: "meta", id: "2" } },
      ],
    }),
    2,
  );
  assertEquals(
    turnPathStopCount({
      kind: "tool",
      toolDetails: [
        { id: "c1" },
        { id: "c2" },
        { id: "c3" },
      ],
    }),
    3,
  );
  // Coalesced stops retain their underlying item count when folded.
  assertEquals(
    shouldCompactTurnSteps(true, [{ kind: "tool", occurrenceCount: 2 }]),
    true,
  );
});

Deno.test("2.408: isStopFoldBreakout and partitionProgressiveTurnSteps fold finished stretches around breakouts with stable disclosure keys", () => {
  const stop = (
    id: string,
    kind: TurnPathStop["kind"],
    executionState: TurnPathStop["executionState"] = "completed",
    occurrenceCount = 1,
  ): TurnPathStop => ({
    id,
    kind,
    label: id,
    preview: id,
    executionState,
    occurrenceCount,
  });

  assertEquals(isStopFoldBreakout(stop("s1", "tool", "completed")), false);
  assertEquals(isStopFoldBreakout(stop("s2", "tool", "live")), true);
  assertEquals(isStopFoldBreakout(stop("s3", "tool", "failed")), true);
  assertEquals(isStopFoldBreakout(stop("s4", "error", "completed")), false);
  assertEquals(isStopFoldBreakout(stop("fatal", "error", "failed")), true);
  assertEquals(
    isStopFoldBreakout({
      ...stop("unknown", "error"),
      executionState: undefined,
    }),
    true,
  );
  assertEquals(
    isStopFoldBreakout(stop("s5", "permission-pending", "live")),
    true,
  );
  assertEquals(
    isStopFoldBreakout(stop("s6", "permission-rejected", "failed")),
    true,
  );

  // As steps accrue during a live turn, the leading fold key stays stable ("reply:u1:before").
  const s1 = stop("s1", "tool", "completed");
  const s2 = stop("s2", "tool", "completed");
  const s3Live = stop("s3", "tool", "live");
  const firstFold = partitionProgressiveTurnSteps(
    [s1, s2, s3Live],
    false,
    "reply:u1:before",
  );
  assertEquals(
    firstFold.segments.map((seg) =>
      seg.kind === "fold"
        ? [seg.kind, seg.key, seg.stops.map((s) => s.id)]
        : [seg.kind, seg.stops.map((s) => s.id)]
    ),
    [
      ["fold", "reply:u1:before", ["s1", "s2"]],
      ["visible", ["s3"]],
    ],
  );

  const s3Done = stop("s3", "tool", "completed");
  const s4Live = stop("s4", "tool", "live");
  const secondFold = partitionProgressiveTurnSteps(
    [s1, s2, s3Done, s4Live],
    false,
    "reply:u1:before",
  );
  assertEquals(
    secondFold.segments.map((seg) =>
      seg.kind === "fold"
        ? [seg.kind, seg.key, seg.stops.map((s) => s.id)]
        : [seg.kind, seg.stops.map((s) => s.id)]
    ),
    [
      ["fold", "reply:u1:before", ["s1", "s2", "s3"]],
      ["visible", ["s4"]],
    ],
  );

  // Between model calls, every completed stop folds without a stranded tail.
  const betweenCalls = partitionProgressiveTurnSteps(
    [s1, s2, s3Done],
    false,
    "reply:u1:before",
  );
  assertEquals(betweenCalls.completedPrefix.map((s) => s.id), [
    "s1",
    "s2",
    "s3",
  ]);
  assertEquals(betweenCalls.liveTail, []);

  // Early breakout: fold finished stretches BOTH before and after the breakout with stable keys.
  const breakout = stop("brk", "permission-rejected", "failed");
  const s5 = stop("s5", "tool", "completed");
  const s6 = stop("s6", "tool", "completed");
  const s7Live = stop("s7", "tool", "live");
  const aroundBreakout = partitionProgressiveTurnSteps(
    [s1, s2, breakout, s5, s6, s7Live],
    false,
    "reply:u1:before",
  );
  assertEquals(
    aroundBreakout.segments.map((seg) =>
      seg.kind === "fold"
        ? [seg.kind, seg.key, seg.stops.map((s) => s.id)]
        : [seg.kind, seg.stops.map((s) => s.id)]
    ),
    [
      ["fold", "reply:u1:before", ["s1", "s2"]],
      ["visible", ["brk"]],
      ["fold", "reply:u1:before:after:brk", ["s5", "s6"]],
      ["visible", ["s7"]],
    ],
  );

  // Settling cannot hide a rejected permission; both stretch keys stay stable.
  const settledAll = partitionProgressiveTurnSteps(
    [s1, s2, breakout, s5, s6, stop("s7", "tool", "completed")],
    true,
    "reply:u1:before",
  );
  assertEquals(
    settledAll.segments.map((segment) =>
      segment.kind === "fold"
        ? [segment.kind, segment.key, segment.stops.map((stop) => stop.id)]
        : [segment.kind, segment.stops.map((stop) => stop.id)]
    ),
    [
      ["fold", "reply:u1:before", ["s1", "s2"]],
      ["visible", ["brk"]],
      ["fold", "reply:u1:before:after:brk", ["s5", "s6", "s7"]],
    ],
  );
});

Deno.test("2.408: shouldShowEmptyProsePlaceholder and shouldShowReplyRow never show empty prose while running or on intermediate slices", () => {
  const base = {
    hasTurnPath: true,
    settled: true,
    isTailRun: true,
    streaming: false,
    progress: false,
    hasMessageBody: false,
    hasEndContent: false,
    hasRecovery: false,
    hasActivity: true,
  };
  // Running turn -> never shows placeholder, omits empty reply row.
  assertEquals(
    shouldShowEmptyProsePlaceholder({ ...base, settled: false }),
    false,
  );
  assertEquals(
    shouldShowReplyRow({
      hasTurnPath: true,
      hasMessageBody: false,
      hasEndContent: false,
      progress: false,
      hasRecovery: false,
      showEmptyProsePlaceholder: false,
      hasFoldedSteps: true,
      hasAnySteps: true,
    }),
    false,
  );
  // Intermediate split slice -> never shows placeholder, omits empty reply row.
  assertEquals(
    shouldShowEmptyProsePlaceholder({ ...base, isTailRun: false }),
    false,
  );
  // The placeholder candidate is suppressed by the singleton's folded reply row.
  assertEquals(shouldShowEmptyProsePlaceholder(base), true);
  assertEquals(
    shouldShowReplyRow({
      hasTurnPath: true,
      hasMessageBody: false,
      hasEndContent: false,
      progress: false,
      hasRecovery: false,
      showEmptyProsePlaceholder: true,
      hasFoldedSteps: shouldCompactTurnSteps(true, [{ kind: "tool-shell" }]),
      hasAnySteps: true,
    }),
    false,
  );
  // Settled tail with folded steps -> suppresses empty reply row so fold meets footer.
  assertEquals(
    shouldShowReplyRow({
      hasTurnPath: true,
      hasMessageBody: false,
      hasEndContent: false,
      progress: false,
      hasRecovery: false,
      showEmptyProsePlaceholder: true,
      hasFoldedSteps: true,
      hasAnySteps: true,
    }),
    false,
  );
});

Deno.test("2.408 regression: 15-call tool-only live turn with 1 mid-turn system and 6 mid-turn permission clusters stays 1 reply run, 1 footer, 0 empty prose while running, and folds completed prefix", () => {
  const prompt: Message = {
    id: "u1",
    sessionID: "s",
    role: "user",
    time: { created: 1000 },
    parts: [],
  };
  const toolStep = (
    n: number,
    running = false,
  ): AssistantMessage => ({
    id: `a${n}`,
    sessionID: "s",
    role: "assistant",
    replyTo: "u1",
    agent: "build",
    model: { provider: "fixture", model: "scripted" },
    tokens: {
      input: 10,
      output: 5,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    cost: 0.001,
    interrupted: false,
    time: running
      ? { created: 1000 + n * 100 }
      : { created: 1000 + n * 100, completed: 1000 + n * 100 + 50 },
    runStatus: { turnID: "u1", at: 1000 + n * 100, state: "running" },
    parts: [{
      id: `a${n}:tool`,
      kind: "tool",
      call: n % 2 === 0
        ? {
          tool: "bash",
          callID: `c${n}`,
          status: running ? "running" : "completed",
          command: `echo step-${n}`,
          output: running ? "" : `step-${n}`,
          time: running
            ? { start: 1000 + n * 100 }
            : { start: 1000 + n * 100, end: 1000 + n * 100 + 40 },
        }
        : {
          tool: "read",
          callID: `c${n}`,
          status: running ? "running" : "completed",
          path: `file-${n}.ts`,
          loaded: [],
          time: running
            ? { start: 1000 + n * 100 }
            : { start: 1000 + n * 100, end: 1000 + n * 100 + 40 },
        },
    }],
  });
  const midSystem: ContextMessage = {
    id: "sys_mid",
    sessionID: "s",
    role: "context",
    time: { created: 1260 },
    source: {
      kind: "fixture/system",
      preview: "Updated workspace instructions",
    },
    parts: [{
      id: "sys_mid:record",
      kind: "external",
      name: "fixture/system",
      source: {
        kind: "fixture/system",
        preview: "Updated workspace instructions",
      },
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
  };
  const midPerm = (
    cluster: number,
    index: number,
    at: number,
  ): ContextMessage => ({
    id: `perm_${cluster}_${index}`,
    sessionID: "s",
    role: "context",
    time: { created: at },
    parts: [{
      id: `perm_${cluster}_${index}:outcome`,
      kind: "external",
      name: "fixture/request-outcome",
      source: {
        kind: "fixture/request-outcome",
        payload: JSON.stringify({
          event: { data: { reply: "once", actor: "user" } },
          request: {
            action: "external_directory",
            patterns: [`/ext/dir-${cluster}-${index}`],
          },
        }),
      },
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
        state: {
          key: "once",
          label: "once",
          facts: { active: false, terminal: true },
        },
        parameters: [
          { key: "actor", label: "actor", value: "user" },
          { key: "outcome", label: "outcome", value: "once" },
          {
            key: "patterns",
            label: "patterns",
            value: `/ext/dir-${cluster}-${index}`,
          },
        ],
      },
    }],
  });

  // Build exact chronological stream: 15 tool calls, 1 mid-turn system (after step 2),
  // 6 mid-turn permission clusters (after steps 3, 5, 7, 9, 11, 13; 2 grants per cluster).
  const messages: Message[] = [prompt];
  for (let n = 1; n <= 15; n++) {
    messages.push(toolStep(n, n === 15));
    if (n === 2) messages.push(midSystem);
    if (n >= 3 && n <= 13 && n % 2 === 1) {
      const cluster = (n - 1) / 2;
      messages.push(midPerm(cluster, 1, 1000 + n * 100 + 60));
      messages.push(midPerm(cluster, 2, 1000 + n * 100 + 70));
    }
  }

  const projection = createTranscriptProjection();
  projection.reset(messages);

  // 1. Single reply run + single tail footer owner (zero shattering).
  assertEquals(projection.state.replyIDs, ["u1", "reply:u1"]);
  assertEquals(projection.state.records.keys, ["u1", "reply:u1"]);
  const replyEntry = projection.state.repliesByID["reply:u1"];
  assertEquals(replyEntry.isTailRun, true);
  assertEquals(replyEntry.runStatus?.state, "running");
  // Every native record (15 steps + 1 system + 12 permissions = 28) is retained.
  assertEquals(replyEntry.messageIDs.length, 28);
  assertEquals(replyEntry.messageIDs.includes("sys_mid"), true);
  assertEquals(replyEntry.messageIDs.includes("perm_6_2"), true);

  // 2. Project work runs and turn-path stops.
  const runs = workRuns({
    parts: replyEntry.message.parts,
    segments: replyEntry.segments,
    terminal: false,
    runStatus: replyEntry.runStatus,
    now: 2600,
    presentation: (part) => {
      if (part.kind === "tool") {
        return {
          work: { start: part.call.time.start, end: part.call.time.end },
          run: {
            label: part.call.tool === "bash"
              ? `Run ${part.call.command}`
              : part.call.tool === "read"
              ? `Read ${part.call.path}`
              : part.call.tool,
          },
        };
      }
      return unknownPartPresentation(part);
    },
  });
  const path = projectReplyTurnPath({
    ownerID: replyEntry.key,
    segments: replyEntry.segments,
    runs: runs.runs,
    showWorkStrip: runs.showStrip,
    workSummary: runs.summary,
    workActionText: runs.actionText,
  });

  // In-turn system and permission stops carry event dot, permission-allowed shields, and NativeSource records.
  const systemStops = path.before.filter((s) => s.kind === "event");
  const permStops = path.before.filter((s) => s.kind === "permission-allowed");
  assertEquals(systemStops.length, 1);
  assertEquals(systemStops[0].records?.length, 1);
  assertEquals(permStops.length, 6);
  for (const permStop of permStops) {
    assertEquals(permStop.label, "Permission once · external_directory (2)");
    assertEquals(permStop.occurrenceCount, 2);
    assertEquals(permStop.records?.length, 2);
  }

  // 3. Progressive live folding: completed prefix folded, 15th active step visible, 0 empty-prose placeholder.
  const settled = isReplyTurnSettled(replyEntry, true);
  assertEquals(settled, false);
  const progressive = partitionProgressiveTurnSteps(
    path.before,
    settled,
    "reply:u1:before",
  );
  assertEquals(progressive.segments.length, 2);
  assertEquals(progressive.segments[0].kind, "fold");
  assertEquals(
    progressive.segments[0].kind === "fold" ? progressive.segments[0].key : "",
    "reply:u1:before",
  );
  assertEquals(progressive.liveTail.length, 1);
  assertEquals(progressive.liveTail[0].executionState, "live");
  assertEquals(progressive.liveTail[0].label, "Read file-15.ts");
  assertEquals(
    shouldShowEmptyProsePlaceholder({
      hasTurnPath: true,
      settled,
      isTailRun: replyEntry.isTailRun !== false,
      streaming: false,
      progress: false,
      hasMessageBody: false,
      hasEndContent: false,
      hasRecovery: false,
      hasActivity: path.before.length > 0,
    }),
    false,
  );
  assertEquals(
    shouldShowReplyRow({
      hasTurnPath: true,
      hasMessageBody: false,
      hasEndContent: false,
      progress: false,
      hasRecovery: false,
      showEmptyProsePlaceholder: false,
      hasFoldedSteps: true,
      hasAnySteps: path.before.length > 0,
    }),
    false,
  );
});

Deno.test("2.412: summarizeTurnStepStops preserves combined duration across mid-turn permissions/events and builds detailed badge tooltips", async () => {
  const { summarizeTurnStepStops } = await import(
    "../components/turn-path-collapse.ts"
  );
  const stops: TurnPathStop[] = [
    {
      id: "s-skill",
      kind: "skill",
      label: "otk-vm",
      preview: "Load skill otk-vm",
      skill: { name: "otk-vm", text: "", status: "completed" },
      durationMs: 300,
    },
    {
      id: "s-perm",
      kind: "permission-allowed",
      label: "Permission once · external_directory",
      preview: "Permission once · external_directory",
      detail: "/home/user/Documents/otk/*",
    },
    {
      id: "s-read",
      kind: "tool-read",
      label: "Read TurnPathFold.tsx",
      preview: "Read TurnPathFold.tsx",
      durationMs: 700,
    },
    {
      id: "s-sys",
      kind: "event",
      label: "System · Instructions updated",
      preview: "System · Instructions updated",
    },
    {
      id: "s-bash",
      kind: "tool-shell",
      label: "Run deno test",
      preview: "Run deno test",
      durationMs: 1500,
    },
  ];
  const summary = summarizeTurnStepStops(stops);
  assertEquals(summary.count, 5);
  assertEquals(summary.durationMs, 2500);
  assertEquals(summary.badges, [
    {
      kind: "skill",
      count: 1,
      label: "1 skill load",
      details: ["otk-vm"],
      tooltip: "1 skill load\n- otk-vm",
    },
    {
      kind: "tool-shell",
      count: 1,
      label: "1 shell command",
      details: ["Run deno test"],
      tooltip: "1 shell command\n- Run deno test",
    },
    {
      kind: "tool-read",
      count: 1,
      label: "1 file read",
      details: ["Read TurnPathFold.tsx"],
      tooltip: "1 file read\n- Read TurnPathFold.tsx",
    },
    {
      kind: "permission-allowed",
      count: 1,
      label: "1 allowed permission",
      details: [
        "Permission once · external_directory - /home/user/Documents/otk/*",
      ],
      tooltip:
        "1 allowed permission\n- Permission once · external_directory - /home/user/Documents/otk/*",
    },
    {
      kind: "event",
      count: 1,
      label: "1 event",
      details: ["System · Instructions updated"],
      tooltip: "1 event\n- System · Instructions updated",
    },
  ]);
});

Deno.test("2.412: fold row places footsteps+count left of +, summary badges right of +, drops caret, and wires duration/detail tooltips", async () => {
  const read = (path: string) =>
    Deno.readTextFile(new URL(`../components/${path}`, import.meta.url));
  const disclosureTsx = await read("Disclosure.tsx");
  const disclosureCss = await read("Disclosure.css");
  const foldTsx = await read("TurnPathFold.tsx");
  const foldCss = await read("TurnPathFold.css");
  const turnPathTsx = await read("TurnPath.tsx");
  const turnPathCss = await read("TurnPath.css");

  // TurnPathFoldPin renders the left-of-pin slot before the + sign svg, and Disclosure omits the right caret.
  const beforeIdx = turnPathTsx.indexOf("otk-turn-path-fold-before");
  const signIdx = turnPathTsx.indexOf("otk-turn-path-fold-sign");
  assertEquals(beforeIdx > 0 && signIdx > beforeIdx, true);
  assertEquals(
    disclosureTsx.includes("<Show when={!props.hideChevron}>"),
    true,
  );
  assertEquals(
    disclosureCss.includes(".otk-fold-card-surface.no-chevron"),
    true,
  );

  // Structural CSS anchors footsteps left of the spine gutter without moving column 1,
  // and switches to an in-flow inline fallback on narrow viewports so it never clips.
  assertEquals(turnPathCss.includes(".otk-turn-path-fold-before"), true);
  assertEquals(turnPathCss.includes("inset-inline-end: 100%"), true);
  assertEquals(
    turnPathCss.includes("@container session-view (inline-size < 54em)"),
    true,
  );
  assertEquals(
    foldCss.includes("@container session-view (inline-size < 54em)"),
    true,
  );

  // TurnPathFold omits the right caret, places FootstepsIcon+count in TurnPathFoldPin before slot,
  // places FoldBadges directly in labelContent right of +, and wires OTK TooltipHost bindings.
  assertEquals(foldTsx.includes("hideChevron"), true);
  assertEquals(foldTsx.includes("before={hasStepsLead()"), true);
  assertEquals(
    foldTsx.includes('class="otk-turn-path-fold-steps"'),
    true,
  );
  assertEquals(foldTsx.match(/tooltip=\{durationTooltip\(\)\}/g)?.length, 1);
  assertEquals(foldTsx.includes("{...tooltip(durationTooltip())}"), false);
  assertEquals(foldTsx.includes("{...tooltip(badge().tooltip)}"), true);
  assertEquals(foldTsx.includes("title={badge().label}"), false);
  assertEquals(foldCss.includes(".otk-turn-path-fold-steps"), true);

  // TurnPathFoldPin accepts and spreads tooltip() onto the + pin element.
  assertEquals(turnPathTsx.includes("{...tooltip(props.tooltip)}"), true);
});

Deno.test("questionSliceIsTailRun and questionSliceFooterProps gate tail metadata and preserve SolidJS getters", async () => {
  const { questionSliceFooterProps, questionSliceIsTailRun } = await import(
    "../components/turn-path-collapse.ts"
  );

  // Only the final slice of a tail reply is a tail run.
  assertEquals(questionSliceIsTailRun(true, 0, 2), false);
  assertEquals(questionSliceIsTailRun(true, 1, 2), true);
  assertEquals(questionSliceIsTailRun(false, 0, 2), false);
  assertEquals(questionSliceIsTailRun(false, 1, 2), false);

  let workReads = 0;
  let openReads = 0;
  let currentWork = { id: "w1" };
  let currentOpen = () => "open-1";
  const replyFooter = {
    get work() {
      workReads++;
      return currentWork;
    },
    get openRunWork() {
      openReads++;
      return currentOpen;
    },
    usage: { total: 10 },
    summary: { state: "ready" as const },
    runStatus: { state: "done" as const },
    openUsage: () => () => {},
    usageError: () => undefined,
  };

  // Slices 0..N-2 receive empty footer props without reading getters.
  assertEquals(questionSliceFooterProps(replyFooter, true, 0, 2), {});
  assertEquals(questionSliceFooterProps(replyFooter, false, 0, 2), {});
  assertEquals([workReads, openReads], [0, 0]);

  // Final slice of a tail reply receives the full replyFooter object untouched.
  const tailFinal = questionSliceFooterProps(replyFooter, true, 1, 2);
  assertEquals(tailFinal === replyFooter, true);
  assertEquals([workReads, openReads], [0, 0]);

  // Final slice of a non-tail split reply omits tail-only metadata and preserves getters lazily.
  const nonTailFinal = questionSliceFooterProps(replyFooter, false, 1, 2);
  assertEquals([workReads, openReads], [0, 0]);
  assertEquals(Object.keys(nonTailFinal).sort(), ["openRunWork", "work"]);
  assertEquals("usage" in nonTailFinal, false);
  assertEquals("summary" in nonTailFinal, false);
  assertEquals("runStatus" in nonTailFinal, false);
  assertEquals(nonTailFinal.work, { id: "w1" });
  assertEquals(nonTailFinal.openRunWork?.(), "open-1");
  currentWork = { id: "w2" };
  currentOpen = () => "open-2";
  assertEquals(nonTailFinal.work, { id: "w2" });
  assertEquals(nonTailFinal.openRunWork?.(), "open-2");
  assertEquals([workReads, openReads], [2, 2]);
});

Deno.test("2.464: shouldShowReplyRow is governed purely by reply-row content ownership", () => {
  const empty = {
    hasTurnPath: true,
    hasMessageBody: false,
    hasEndContent: false,
    progress: false,
    hasRecovery: false,
    showEmptyProsePlaceholder: false,
    hasFoldedSteps: false,
  };
  // Zero-prose failed/interrupted/empty tail reply: never renders a blank reply dot.
  assertEquals(shouldShowReplyRow(empty), false);
  // Non-tail thinking-only/tool-only slice with no prose: omits blank reply dot.
  assertEquals(shouldShowReplyRow({ ...empty, hasAnySteps: true }), false);
  assertEquals(shouldShowReplyRow({ ...empty, hasAnySteps: false }), false);
  // Non-turn-path message keeps its body row.
  assertEquals(shouldShowReplyRow({ ...empty, hasTurnPath: false }), true);
  // Streaming progress owns the reply row.
  assertEquals(shouldShowReplyRow({ ...empty, progress: true }), true);
  // Recovery notice owns the reply row.
  assertEquals(shouldShowReplyRow({ ...empty, hasRecovery: true }), true);
  // Prose body owns the reply row.
  assertEquals(shouldShowReplyRow({ ...empty, hasMessageBody: true }), true);
  // Unfolded tool-only placeholder owns the reply row when no fold or question record exists.
  assertEquals(
    shouldShowReplyRow({ ...empty, showEmptyProsePlaceholder: true }),
    true,
  );
  // Folded silent turn suppresses the empty-prose placeholder.
  assertEquals(
    shouldShowReplyRow({
      ...empty,
      showEmptyProsePlaceholder: true,
      hasFoldedSteps: true,
    }),
    false,
  );
  // Question-only slice suppresses the empty-prose placeholder and blank reply dot.
  assertEquals(
    shouldShowReplyRow({
      ...empty,
      hasEndContent: true,
      showEmptyProsePlaceholder: true,
    }),
    false,
  );
});
