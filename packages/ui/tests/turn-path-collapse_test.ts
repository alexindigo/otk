// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type ActivityGroup,
  aggregateTurnPathBadges,
  isCollapsibleSilentTurn,
  isFoldableIntervalRow,
  isReplyTurnSettled,
  overlayTurnPathCollapse,
  projectTurnPathCollapse,
  resolveTranscriptAnchor,
  shouldCompactTurnSteps,
  silentTurnFoldLabel,
  silentTurnFoldRowKeys,
  silentTurnOwnUsage,
  stepFoldLabel,
  type TranscriptReply,
} from "@otk/client";
import type { Part } from "@otk/protocol";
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
    assertEquals(projection.keys, ["silent-turns:s1", failed.key], failed.key);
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

Deno.test("only settled allowed-permission and milestone intervals can be absorbed", () => {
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
    false,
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

Deno.test("fold projection preserves chronology and singleton rows while folding the settled tail", () => {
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
    "silent-turns:a",
    "prose",
    "c",
    "pending",
    "silent-turns:d",
  ]);
  const first = projection.folds.get("silent-turns:a")!;
  assertEquals(first.turns.map((turn) => turn.rowKeys), [["allow", "a"], [
    "b",
  ]]);
  assertEquals(silentTurnFoldRowKeys(first), ["allow", "a", "b"]);
  assertEquals(projection.members.get("allow")?.turn.key, "a");
  assertEquals(first.actions, 2);
  assertEquals(first.badges.map(({ kind, count }) => [kind, count]), [
    ["permission-allowed", 1],
    ["tool", 2],
  ]);
  assertEquals(
    projectTurnPathCollapse({ ...input, keys: ["allow", "a"] }).keys,
    ["allow", "a"],
  );
  assertEquals(
    projectTurnPathCollapse({
      ...input,
      keys: ["a", "b", "allow"],
    }).keys,
    ["silent-turns:a", "allow"],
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
  assertEquals(standalone.compactedIntervals, new Set(["interval"]));
  assertEquals(
    overlayTurnPathCollapse(standalone, {
      confirmationID: "skill",
    }).compactedIntervals.size,
    0,
  );
  assertEquals(projection.folds.get("silent-turns:a")?.badges, [
    { kind: "skill", count: 1, label: "1 skill load" },
    { kind: "tool", count: 2, label: "2 tool stops" },
    { kind: "event", count: 1, label: "1 event" },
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
      ["permission-allowed", 1, true],
      ["permission-rejected", 1, true],
      ["permission-pending", 1, true],
      ["tool", 400, true],
      ["error", 1, true],
      ["finish", 1, true],
    ],
  );
});

Deno.test("prose turn steps compact only when settled with at least two stops", () => {
  const stops = [{ kind: "tool" }, { kind: "skill" }] as const;
  assertEquals(shouldCompactTurnSteps(true, stops), true);
  assertEquals(shouldCompactTurnSteps(false, stops), false);
  assertEquals(shouldCompactTurnSteps(true, []), false);
  assertEquals(shouldCompactTurnSteps(true, stops.slice(0, 1)), false);
  assertEquals(
    shouldCompactTurnSteps(true, [stops[0], {
      kind: "event",
      completion: true,
    }]),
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
    durationMs: 2000,
    badges: [
      { kind: "skill", count: 1, label: "1 skill load" },
      { kind: "tool", count: 3, label: "3 tool stops" },
    ],
  });
  assertEquals(summarizeTurnStepStops([{ kind: "tool" }, ...stops]), {
    count: 5,
    durationMs: undefined,
    badges: [
      summary.badges[0],
      { kind: "tool", count: 4, label: "4 tool stops" },
    ],
  });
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
      durationMs: 2000,
      badges: [
        { kind: "skill", count: 4, label: "4 skill loads" },
        { kind: "tool", count: 3, label: "3 tool stops" },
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
