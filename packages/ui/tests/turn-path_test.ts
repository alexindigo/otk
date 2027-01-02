// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ActivityGroup, TranscriptReply } from "@otk/client";
import type { Message, Part, ToolCall } from "@otk/protocol";
import type { WorkRun } from "../components/work-log.ts";
import { projectContextRecordStop } from "@otk/client";
import {
  coalesceTurnPathStops,
  equalTurnPathConnections,
  formatTurnPathTiming,
  hasVisibleRunStatus,
  isOutgoingActivityGroup,
  isTurnPathChainRow,
  permissionStopDetail,
  permissionStopKind,
  permissionStopTargets,
  projectIntervalStops,
  projectMilestoneStop,
  projectReplyEndStop,
  projectReplyTurnPath,
  questionSliceSpine,
  replyEndBeadClick,
  replySpineTopology,
  skillEmptyMessage,
  skillStopPayload,
  turnPathErrorStop,
  turnPathRowConnections,
  turnPathRowConnectionsByKey,
  turnPathRunStop,
  turnPathRunStops,
  turnPathStopAction,
} from "../components/turn-path.ts";

Deno.test("2.439: a running subagent event preserves its agent, detail and source", () => {
  const part: Part = {
    id: "report:part",
    kind: "external",
    name: "fixture/subagent",
    source: { kind: "fixture", payload: "Interim report" },
    activity: {
      kindLabel: "Subagent result",
      summary: { kind: "subagent", noun: "helper", plural: "helpers" },
      entity: { label: "Junior", sessionID: "child" },
      title: "update",
      detail: "Menu, then join for the package",
      category: "delegation",
      layout: "row",
      tone: "normal",
      state: {
        key: "running",
        label: "running",
        facts: { active: true, terminal: false },
      },
    },
  };
  const reply: TranscriptReply = {
    key: "report",
    firstID: "report",
    lastID: "report",
    messageIDs: ["report"],
    revision: 1,
    segments: [{ messageID: "report", parts: [part] }],
    message: {
      id: "report",
      role: "context",
      sessionID: "s",
      time: { created: 1000 },
      parts: [part],
    },
  };
  const stop = projectContextRecordStop("report", reply, "activity:report");
  assertEquals(stop.kind, "event");
  assertEquals(
    stop.label,
    "Junior update \u00b7 Menu, then join for the package",
  );
  assertEquals(stop.preview, stop.label);
  assertEquals(stop.executionState, "live");
  assertEquals(stop.childSessionID, "child");
  assertEquals(stop.records?.[0].part, part);
});

Deno.test("2.431: finish and event chips share quiet resting, hover and open paint", async () => {
  const css = await Deno.readTextFile(
    new URL("../components/TurnPath.css", import.meta.url),
  );
  const row = ".otk-turn-path-row:is(.is-event, .is-finish)";
  const chip = `${row} .otk-turn-path-chip`;
  assertEquals(css.includes(`${chip} {\n  background: transparent;`), true);
  assertEquals(
    css.includes(
      `${chip}:hover,\n${row}.is-open .otk-turn-path-chip {\n  background: var(--otk-surface-2);`,
    ),
    true,
  );
  assertEquals(
    css.includes(
      `${row} .otk-turn-path-chip-text {\n  color: var(--otk-fg-3);\n  font-weight: 400;`,
    ),
    true,
  );
  assertEquals(
    /\.otk-turn-path-mark\.is-finish\s*\{[^}]*background: var\(--otk-fg-3\);[^}]*outline: 1px solid var\(--otk-fg-3\);/
      .test(css),
    true,
  );
  assertEquals(css.includes(".otk-turn-path-chip-text.is-finish"), false);
});

Deno.test("2.416: fold timing shares bead styling and stays out of the footsteps layout", async () => {
  const css = await Deno.readTextFile(
    new URL("../components/TurnPath.css", import.meta.url),
  );
  assertEquals(
    /\.otk-turn-path-hover-time,\s*\.otk-turn-path-fold-hover-time\s*\{[^}]*position: absolute;[^}]*inset-inline-end: 100%;/
      .test(css),
    true,
  );
  assertEquals(
    css.includes(
      ".otk-turn-path-pin.is-fold-toggle:hover .otk-turn-path-fold-hover-time",
    ),
    true,
  );
  assertEquals(
    css.includes(
      ".otk-turn-path-fold-toggle:focus-visible .otk-turn-path-fold-hover-time",
    ),
    true,
  );
  for (
    const query of [
      "@media (prefers-reduced-motion: reduce)",
      "@container session-view (inline-size < 70em)",
    ]
  ) {
    assertEquals(
      css.slice(css.indexOf(query)).split("}")[0].includes(
        ".otk-turn-path-fold-hover-time",
      ),
      true,
    );
  }
});

function run(overrides: Partial<WorkRun> = {}): WorkRun {
  return {
    key: "r1",
    lane: "action",
    label: "Used 1 Shell",
    partIDs: ["p-tool-1"],
    live: false,
    failed: false,
    ...overrides,
  };
}

Deno.test("2.481b: stale tool and skill statuses cannot overrule the WorkRun verdict", () => {
  for (const tool of ["read", "skill"] as const) {
    const part: Part = {
      id: "p",
      kind: "tool",
      call: tool === "read"
        ? {
          tool,
          callID: "c",
          status: "running",
          time: { start: 0 },
          path: "x",
          loaded: [],
        }
        : {
          tool,
          callID: "c",
          status: "pending",
          time: { start: 0 },
          name: "skill",
        },
    };
    for (const live of [false, true]) {
      const stop = turnPathRunStop(
        "owner",
        run({ partIDs: ["p"], live }),
        new Map([["p", part]]),
      );
      assertEquals(stop.executionState, live ? "live" : "completed");
    }
  }
});

Deno.test("2.481b: absorbed external records and standalone permission stops honor allowLive", () => {
  for (const kind of ["system", "permission"]) {
    const part: Part = {
      id: "p",
      kind: "external",
      name: "record",
      activity: {
        kindLabel: "Record",
        title: "Update",
        category: "record",
        layout: "row",
        tone: "normal",
        summary: { kind, noun: "record", plural: "records" },
        state: {
          key: "pending",
          label: "Pending",
          facts: { active: true, terminal: false },
        },
      },
    };
    const reply: TranscriptReply = {
      key: "ctx",
      firstID: "ctx",
      lastID: "ctx",
      messageIDs: ["ctx"],
      revision: 1,
      segments: [{ messageID: "ctx", parts: [part] }],
      message: {
        id: "ctx",
        sessionID: "s",
        role: "context",
        time: { created: 0 },
        parts: [part],
      },
    };
    for (const live of [false, true]) {
      assertEquals(
        turnPathRunStops(
          "owner",
          run({ live, partIDs: ["p"] }),
          new Map([["p", part]]),
        )[0].executionState,
        live ? "live" : "completed",
      );
      assertEquals(
        projectContextRecordStop("ctx", reply, "group", live).executionState,
        live ? "live" : "completed",
      );
    }
  }
});

Deno.test("2.420: a single completed shell after prose folds as one inspectable step", async () => {
  const { partitionProgressiveTurnSteps } = await import("@otk/client");
  const { summarizeTurnStepStops } = await import(
    "../components/turn-path-collapse.ts"
  );
  const shell: Part = {
    kind: "tool",
    id: "fioqml-shell",
    call: {
      tool: "bash",
      callID: "fioqml-shell",
      status: "completed",
      command: "git status",
      output: "working tree clean",
      time: { start: 1000, end: 1200 },
    },
  };
  const path = projectReplyTurnPath({
    ownerID: "reply:fioqml",
    segments: [{
      messageID: "fioqml",
      parts: [
        { kind: "text", id: "prose", synthetic: false, blocks: [] },
        shell,
      ],
    }],
    runs: [run({
      key: "fioqml-shell",
      label: "Run git status",
      partIDs: [shell.id],
    })],
  });
  assertEquals(path.before, []);
  const result = partitionProgressiveTurnSteps(
    path.after,
    true,
    "reply:fioqml:after",
  );
  assertEquals(result.segments, [{
    kind: "fold",
    key: "reply:fioqml:after",
    stops: path.after,
  }]);
  assertEquals(summarizeTurnStepStops(result.completedPrefix).count, 1);
  assertEquals(
    result.completedPrefix[0].toolDetails?.[0].input?.text,
    "git status",
  );
  assertEquals(
    result.completedPrefix[0].toolDetails?.[0].output?.text,
    "working tree clean",
  );
});

Deno.test("2.414: standalone execution labels clarify success and retain native outcomes and sources", async () => {
  const { createTranscriptProjection } = await import("@otk/client");
  for (const outcome of ["succeeded", "interrupted", "failed"] as const) {
    const title = `Execution ${outcome}`;
    const source = {
      kind: "event" as const,
      payload: JSON.stringify({ outcome }),
    };
    const completion = outcome === "succeeded";
    const message: Message = {
      id: "execution",
      sessionID: "session",
      role: "context",
      time: { created: 1 },
      parts: [{
        id: "execution-part",
        kind: "external",
        name: "native/idle",
        source,
        activity: {
          title,
          kindLabel: "Execution",
          summary: { kind: "execution", noun: "run", plural: "runs" },
          layout: "row",
          category: "record",
          tone: outcome === "failed" ? "error" : "normal",
          detail: outcome === "failed"
            ? "ECONNRESET"
            : outcome === "interrupted"
            ? "Stopped by user"
            : undefined,
          ...(completion
            ? { completion: { placement: "footer" as const } }
            : {}),
        },
      }],
    };
    // A later system record makes an otherwise silent unowned completion visible.
    const system: Message = {
      ...message,
      id: "system",
      time: { created: 2 },
      parts: [{
        id: "system-part",
        kind: "text",
        blocks: [],
        synthetic: true,
      }],
    };
    const p = createTranscriptProjection();
    p.reset([message, system]);
    const group = p.state.records.groups[p.state.records.owners.execution];
    const [stop] = projectIntervalStops(group, p.state.repliesByID);
    assertEquals(
      stop.label,
      completion
        ? "Run completed (no reply)"
        : `${title} · ${
          outcome === "failed" ? "ECONNRESET" : "Stopped by user"
        }`,
    );
    assertEquals(
      stop.executionState,
      outcome === "failed" ? "failed" : "completed",
    );
    assertEquals(stop.records?.[0].part, message.parts[0]);
    assertEquals(
      stop.records?.[0].part.kind === "external" &&
        stop.records[0].part.activity?.title,
      title,
    );
    assertEquals(
      stop.records?.[0].part.kind === "external" && stop.records[0].part.source,
      source,
    );
  }
});

Deno.test("2.414: standaloneExecutionStopLabel only changes a successful execution completion", async () => {
  const {
    standaloneExecutionStopLabel,
    projectContextRecordStop,
    createTranscriptProjection,
  } = await import("@otk/client");
  const p = createTranscriptProjection();
  p.reset([{
    id: "success",
    sessionID: "session",
    role: "context",
    time: { created: 1 },
    parts: [{
      id: "part",
      kind: "external",
      name: "idle",
      activity: {
        title: "Execution succeeded",
        kindLabel: "Execution",
        layout: "row",
        tone: "normal",
        category: "record",
        summary: { kind: "execution", noun: "run", plural: "runs" },
        completion: { placement: "footer" },
      },
    }],
  }]);
  const native = projectContextRecordStop(
    "success",
    p.state.repliesByID.success,
    "group",
  );
  assertEquals(native.label, "Execution succeeded");
  assertEquals(standaloneExecutionStopLabel(native), "Execution succeeded");
  assertEquals(
    standaloneExecutionStopLabel({ ...native, completion: true }),
    "Run completed (no reply)",
  );
  assertEquals(
    standaloneExecutionStopLabel({ ...native, completion: true, records: [] }),
    "Execution succeeded",
  );
});

Deno.test("turnPathRunStop formats action, repeated count, delegation agent, and failure reason", () => {
  const action = turnPathRunStop("reply:u1", run());
  assertEquals(action, {
    id: "reply:u1:run:r1",
    kind: "tool",
    label: "Used 1 Shell",
    preview: "Used 1 Shell",
    detail: "Used 1 Shell",
    runKey: "r1",
    childSessionID: undefined,
    executionState: "completed",
    occurrenceCount: 1,
  });

  const repeated = turnPathRunStop(
    "reply:u1",
    run({
      key: "r2",
      label: "Read file",
      partIDs: ["p1", "p2", "p3"],
      failureReason: "ENOENT",
    }),
  );
  assertEquals(repeated.label, "Read file (3)");
  assertEquals(repeated.detail, "Read file - ENOENT");
  assertEquals(repeated.occurrenceCount, 3);
  assertEquals(repeated.executionState, "completed");

  const liveRun = turnPathRunStop(
    "reply:u1",
    run({ key: "r-live", live: true, partIDs: ["p-live"] }),
  );
  assertEquals(liveRun.executionState, "live");
  assertEquals(liveRun.occurrenceCount, 1);

  const delegation = turnPathRunStop(
    "reply:u1",
    run({
      key: "r3",
      lane: "delegation",
      label: "Run Real-Load Staging R15",
      agent: "general",
      child: "tstv1-ses_child",
      partIDs: ["p-task"],
    }),
  );
  assertEquals(delegation.preview, "General - Run Real-Load Staging R15");
  assertEquals(delegation.kind, "tool-delegate");
  assertEquals(delegation.childSessionID, "tstv1-ses_child");
});

Deno.test("tool spine stops unfold each run member's payload rather than its chip label", () => {
  const base = { status: "completed", time: {} } as const;
  const code = 'return search({ query: "sessions" });';
  const calls: ToolCall[] = [
    {
      ...base,
      tool: "external",
      callID: "execute",
      name: "execute",
      summary: "execute",
      input: JSON.stringify({ code }),
      output: "Session results",
    },
    {
      ...base,
      tool: "external",
      callID: "read",
      name: "read_file",
      summary: "File Projects/otk/README.md",
      input: '{"path":"Projects/otk/README.md"}',
    },
    {
      ...base,
      tool: "external",
      callID: "command",
      name: "run_command",
      summary: "ls -la",
      output: "README.md",
    },
    {
      ...base,
      tool: "bash",
      callID: "bash",
      command: "git status",
      output: "working tree clean",
    },
  ];
  const parts = calls.map((call): Part => ({
    kind: "tool",
    id: `part-${call.callID}`,
    call,
  }));
  const runs = parts.map((part, index) =>
    run({ key: part.id, label: calls[index].tool, partIDs: [part.id] })
  );
  const path = projectReplyTurnPath({
    ownerID: "reply",
    segments: [{ messageID: "reply", parts }],
    runs,
  });
  assertEquals(path.before.map((stop) => stop.detail), [
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  assertEquals(path.before.map((stop) => stop.toolDetails?.[0].input?.text), [
    code,
    '{\n  "path": "Projects/otk/README.md"\n}',
    undefined,
    "git status",
  ]);
  assertEquals(path.before.map((stop) => stop.toolDetails?.[0].output?.text), [
    "Session results",
    undefined,
    "README.md",
    "working tree clean",
  ]);
  const grouped = turnPathRunStop(
    "reply",
    run({
      label: "Run command",
      partIDs: [parts[2].id, "not-a-tool", parts[3].id],
      failureReason: "Command failed",
      child: "helper",
    }),
    new Map(parts.map((part) => [part.id, part])),
  );
  assertEquals(grouped.detail, "Run command - Command failed");
  assertEquals(grouped.childSessionID, "helper");
  assertEquals(grouped.toolDetails?.map(({ id }) => id), ["command", "bash"]);
});

Deno.test("projectReplyTurnPath orders pre-prose and post-prose runs around reply and optional Work log end", () => {
  const textPart = (id: string): Part => ({
    kind: "text",
    id,
    synthetic: false,
    blocks: [],
  });
  const toolPart = (id: string): Part => ({ kind: "meta", id });
  const segments: TranscriptReply["segments"] = [
    {
      messageID: "a1",
      turnID: "u1",
      parts: [toolPart("t-before"), textPart("txt-1"), toolPart("t-after")],
    },
  ];
  const path = projectReplyTurnPath({
    ownerID: "reply:u1",
    segments,
    runs: [
      run({
        key: "think",
        lane: "thinking",
        label: "Thought",
        partIDs: ["th"],
      }),
      run({ key: "b", label: "Run git status", partIDs: ["t-before"] }),
      run({ key: "a", label: "Edit file", partIDs: ["t-after"] }),
    ],
    showWorkStrip: true,
    workSummary: "Work log - 2 actions",
    replyPreview: "TLDR: checks passed.\nSecond line ignored.",
  });
  assertEquals(path.before.map((s) => s.runKey), ["b"]);
  assertEquals(path.after.map((s) => s.runKey), ["a"]);
  assertEquals(path.reply.kind, "reply");
  assertEquals(path.reply.preview, "Reply - TLDR: checks passed.");
  assertEquals(path.end?.kind, "end");
  assertEquals(path.end?.preview, "Turn path - Work log - 2 actions");

  const plain = projectReplyTurnPath({
    ownerID: "reply:u2",
    segments: [{ messageID: "a2", parts: [textPart("txt-2")] }],
    showWorkStrip: false,
    replyStartedAt: 1000,
    replyDurationMs: 250,
  });
  assertEquals(plain.before, []);
  assertEquals(plain.after, []);
  assertEquals(plain.end, {
    id: "reply:u2:end",
    kind: "end",
    label: "End of reply",
    preview: "End of reply",
    startedAt: 1000,
    durationMs: 250,
  });

  const nonTailPlain = projectReplyTurnPath({
    ownerID: "reply:u3",
    segments: [{ messageID: "a3", parts: [textPart("txt-3")] }],
    isTailRun: false,
    showWorkStrip: false,
  });
  assertEquals(nonTailPlain.end, undefined);

  const nonTailWithWork = projectReplyTurnPath({
    ownerID: "reply:u4",
    segments: [{ messageID: "a4", parts: [textPart("txt-4")] }],
    isTailRun: false,
    showWorkStrip: true,
    workSummary: "Work log - 1 action",
  });
  assertEquals(nonTailWithWork.end, {
    id: "reply:u4:end",
    kind: "end",
    label: "Work log",
    preview: "Turn path - Work log - 1 action",
  });
});

Deno.test("projectMilestoneStop selects pure single subagent/shell completions and leaves mixed/error groups to ActivityGroup", () => {
  const subagentMessage: Message = {
    id: "syn1",
    sessionID: "tstv1-s",
    role: "context",
    time: { created: 10 },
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
        entity: { label: "General", sessionID: "tstv1-child" },
        child: { label: "Open helper", sessionID: "tstv1-child" },
        title: "finished",
        detail: "Execute 2.323 R14 fixes",
        layout: "row",
        category: "delegation",
        tone: "normal",
      },
    }],
  };
  const reply: TranscriptReply = {
    key: "syn1",
    firstID: "syn1",
    lastID: "syn1",
    messageIDs: ["syn1"],
    segments: [{ messageID: "syn1", parts: subagentMessage.parts }],
    message: subagentMessage,
    revision: 1,
  };
  const group: ActivityGroup = {
    key: "activity:syn1",
    members: ["syn1"],
    title: "1 helper finished",
    interval: true,
    silent: false,
    breakouts: [],
    revision: 1,
  };
  const stop = projectMilestoneStop(group, { syn1: reply });
  assertEquals(stop, {
    id: "activity:syn1",
    kind: "finish",
    label: "General finished - Execute 2.323 R14 fixes",
    preview: "General finished - Execute 2.323 R14 fixes",
    detail: "Execute 2.323 R14 fixes",
    childSessionID: "tstv1-child",
    startedAt: 10,
  });

  const external = subagentMessage.parts[0];
  if (external.kind !== "external" || !external.activity) {
    throw new Error("Expected milestone activity");
  }
  for (
    const detail of [
      undefined,
      "finished",
      "General finished",
      "Execute 2.323 R14 fixes",
    ]
  ) {
    const title = detail === "Execute 2.323 R14 fixes"
      ? "finished - Execute 2.323 R14 fixes"
      : "finished";
    const message = {
      ...subagentMessage,
      parts: [{
        ...external,
        activity: { ...external.activity, title, detail },
      }],
    };
    const projected = projectMilestoneStop(group, {
      syn1: {
        ...reply,
        message,
        segments: [{ messageID: "syn1", parts: message.parts }],
      },
    });
    assertEquals(projected?.label, `General ${title}`);
    assertEquals(projected?.preview, projected?.label);
  }

  // Mixed multi-member group stays on standard ActivityGroup.
  assertEquals(
    projectMilestoneStop(
      { ...group, members: ["syn1", "perm1"] },
      { syn1: reply },
    ),
    undefined,
  );
  // Error breakout stays on standard ActivityGroup.
  assertEquals(
    projectMilestoneStop(
      { ...group, breakouts: ["syn1"] },
      { syn1: reply },
    ),
    undefined,
  );
});

Deno.test("formatTurnPathTiming combines clock start time and elapsed duration via metaList", () => {
  const fmt = (at: number) => `T${at}`;
  assertEquals(formatTurnPathTiming(100, 1800, fmt), "T100 · 1.8s");
  assertEquals(formatTurnPathTiming(100, undefined, fmt), "T100");
  assertEquals(formatTurnPathTiming(undefined, 24_000, fmt), "24s");
  assertEquals(formatTurnPathTiming(undefined, undefined, fmt), undefined);
  assertEquals(formatTurnPathTiming(100, 1800), "1.8s");
});

Deno.test("turnPathRunStop and turnPathErrorStop carry real timing and reserve terminal failures for the reply end", () => {
  const timed = turnPathRunStop(
    "reply:u1",
    run({ key: "r-time", start: 1000, end: 2800 }),
  );
  assertEquals(timed.startedAt, 1000);
  assertEquals(timed.durationMs, 1800);

  // When WorkRun omits start/end, turnPathRunStop derives timing from underlying tool call timestamps.
  const toolPartA: Part = {
    kind: "tool",
    id: "p-timed-a",
    call: {
      tool: "read",
      callID: "c-timed-a",
      status: "completed",
      path: "a.ts",
      loaded: [],
      time: { start: 2000, end: 2450 },
    },
  };
  const toolPartB: Part = {
    kind: "tool",
    id: "p-timed-b",
    call: {
      tool: "read",
      callID: "c-timed-b",
      status: "completed",
      path: "b.ts",
      loaded: [],
      time: { start: 2500, end: 3100 },
    },
  };
  const derivedFromParts = turnPathRunStop(
    "reply:u1",
    run({
      key: "r-derived",
      label: "Read 2 files",
      partIDs: ["p-timed-a", "p-timed-b"],
    }),
    new Map([
      [toolPartA.id, toolPartA],
      [toolPartB.id, toolPartB],
    ]),
  );
  assertEquals(derivedFromParts.startedAt, 2000);
  assertEquals(derivedFromParts.durationMs, 1100);

  const failedRun = run({
    key: "r-fail",
    label: "Run checks",
    partIDs: ["p-fail"],
    start: 3000,
    end: 3800,
    failed: true,
    failureReason: "Exited with code 7",
  });
  const errStop = turnPathErrorStop("reply:u1", failedRun);
  assertEquals(errStop, {
    id: "reply:u1:error:r-fail",
    kind: "error",
    label: "Run checks",
    preview: "Run checks - Exited with code 7",
    detail: "Run checks - Exited with code 7",
    runKey: "r-fail",
    childSessionID: undefined,
    executionState: "failed",
    occurrenceCount: 1,
    startedAt: 3000,
    durationMs: 800,
  });

  const path = projectReplyTurnPath({
    ownerID: "reply:u1",
    segments: [{
      messageID: "a1",
      parts: [{ kind: "meta", id: "p-ok" }, { kind: "meta", id: "p-fail" }],
    }],
    runs: [
      run({
        key: "r-ok",
        label: "Read file",
        partIDs: ["p-ok"],
        start: 1000,
        end: 1500,
      }),
      failedRun,
    ],
    showWorkStrip: true,
    replyStartedAt: 1000,
    replyDurationMs: 2800,
    runStatus: {
      turnID: "u1",
      state: "failed",
      at: 3800,
      cause: "Exited with code 7",
    },
  });
  assertEquals(path.before.map((s) => s.runKey), ["r-ok"]);
  assertEquals(path.after, []);
  assertEquals(path.reply.startedAt, 1000);
  assertEquals(path.reply.durationMs, 2800);
  assertEquals(path.end?.startedAt, 1000);
  assertEquals(path.end?.durationMs, 2800);
});

Deno.test("permissionStopKind and projectIntervalStops classify allowed, rejected, pending, and multi-permission intervals", () => {
  const permReply = (
    id: string,
    overrides: Partial<
      NonNullable<Extract<Part, { kind: "external" }>["activity"]>
    > = {},
    created = 200,
  ): TranscriptReply => {
    const message: Message = {
      id,
      sessionID: "tstv1-s",
      role: "context",
      time: { created },
      parts: [{
        kind: "external",
        id: `${id}:record`,
        name: "fixture/permission",
        activity: {
          kindLabel: "Permission",
          summary: {
            kind: "permission",
            noun: "permission",
            plural: "permissions",
          },
          title: "Permission once",
          detail: "Write signing-broker.md",
          layout: "row",
          category: "record",
          tone: "normal",
          state: {
            key: "once",
            label: "once",
            facts: { active: false, terminal: true },
          },
          ...overrides,
        },
      }],
    };
    return {
      key: id,
      firstID: id,
      lastID: id,
      messageIDs: [id],
      segments: [{ messageID: id, parts: message.parts }],
      message,
      revision: 1,
    };
  };

  const allowed = permReply("p1", {}, 100);
  const rejected = permReply("p2", {
    title: "Permission reject",
    state: {
      key: "reject",
      label: "reject",
      facts: { active: false, terminal: true },
    },
  }, 200);
  const pending = permReply("p3", {
    title: "Permission pending",
    state: {
      key: "queued",
      label: "Queued",
      facts: { active: false, terminal: false },
    },
  }, 300);

  assertEquals(
    permissionStopKind(
      (allowed.message.parts[0] as Extract<Part, { kind: "external" }>)
        .activity!,
    ),
    "permission-allowed",
  );
  assertEquals(
    permissionStopKind(
      (rejected.message.parts[0] as Extract<Part, { kind: "external" }>)
        .activity!,
    ),
    "permission-rejected",
  );
  assertEquals(
    permissionStopKind(
      (pending.message.parts[0] as Extract<Part, { kind: "external" }>)
        .activity!,
    ),
    "permission-pending",
  );

  const multiGroup: ActivityGroup = {
    key: "activity:p1",
    members: ["p1", "p2"],
    title: "2 permissions",
    interval: true,
    silent: false,
    breakouts: [],
    revision: 1,
  };
  const stops = projectIntervalStops(multiGroup, {
    p1: allowed,
    p2: rejected,
  });
  assertEquals(stops.map((s) => s.kind), [
    "permission-allowed",
    "permission-rejected",
  ]);
  assertEquals(stops.map((s) => s.startedAt), [100, 200]);
  assertEquals(stops[0].label, "Permission once · Write signing-broker.md");
  assertEquals(
    stops[0].records?.map(({ part }) => part),
    allowed.message.parts,
  );
  assertEquals(
    stops[1].records?.map(({ part }) => part),
    rejected.message.parts,
  );

  // Pending breakouts stay visible as shield stops in the spine.
  assertEquals(
    projectIntervalStops(
      { ...multiGroup, members: ["p3"], breakouts: ["p3"] },
      { p3: pending },
    ).map((stop) => stop.kind),
    ["permission-pending"],
  );

  // V1 single rejected permission with terminal tone="error" breakout still maps to red shield stop.
  const v1Rejected = permReply("p4", {
    title: "Permission rejected",
    tone: "error",
    state: {
      key: "rejected",
      label: "Permission rejected",
      facts: { active: false, terminal: true },
    },
  }, 400);
  const v1Stops = projectIntervalStops(
    { ...multiGroup, key: "activity:p4", members: ["p4"], breakouts: ["p4"] },
    { p4: v1Rejected },
  );
  assertEquals(v1Stops.map((s) => s.kind), ["permission-rejected"]);
});

Deno.test("interval projection keeps order, coalesces identical events, and retains each event's detail", () => {
  function record(
    id: string,
    kind: string,
    detail: string,
    tone: "normal" | "error" = "normal",
  ): TranscriptReply {
    const message: Message = {
      id,
      sessionID: "s",
      role: "context",
      time: { created: 1 },
      parts: [{
        kind: "external",
        id: `${id}:part`,
        name: `fixture/${kind}`,
        activity: {
          kindLabel: kind,
          summary: { kind, noun: kind, plural: kind },
          title: kind === "future" ? "Native update" : kind,
          detail,
          layout: "row",
          category: "record",
          tone,
        },
      }],
    };
    return {
      key: id,
      firstID: id,
      lastID: id,
      messageIDs: [id],
      message,
      segments: [],
      revision: 1,
    };
  }
  const replies = {
    one: record("one", "future", "Changed\nFirst body"),
    two: record("two", "future", "Changed\nSecond body"),
    helper: record("helper", "subagent", "Finished work"),
    three: record("three", "future", "Changed\nLast body"),
    error: record("error", "subagent-failure", "No provider route", "error"),
  };
  const stops = projectIntervalStops({
    key: "activity:one",
    members: Object.keys(replies),
    interval: true,
    title: "Mixed events",
    breakouts: ["error"],
    revision: 1,
  }, replies);
  assertEquals(stops.map(({ kind }) => kind), [
    "event",
    "finish",
    "event",
    "error",
  ]);
  assertEquals(stops[0].label, "Native update · Changed (2)");
  assertEquals(stops[0].detail, "Changed\nFirst body\n\nChanged\nSecond body");
  assertEquals(stops[0].memberIDs?.length, 2);
  assertEquals(stops[2].label, "Native update · Changed");
  assertEquals(stops[3].detail, "No provider route");
});

Deno.test("context record projection preserves native skill content and failure facts", async () => {
  const projection = await import("../components/turn-path.ts");
  const { intervalRecordCategory } = projection;
  const project = Reflect.get(projection, "projectContextRecordStop");
  assertEquals(typeof project, "function");
  function context(part: Part): TranscriptReply {
    return {
      key: "record",
      firstID: "record",
      lastID: "record",
      messageIDs: ["record"],
      message: {
        id: "record",
        sessionID: "s",
        role: "context",
        time: { created: 42 },
        parts: [part],
      },
      segments: [],
      revision: 1,
    };
  }
  const skill = context({
    kind: "external",
    id: "skill",
    name: "native/skill",
    activity: {
      kindLabel: "Skill",
      summary: { kind: "skill", noun: "skill", plural: "skills" },
      title: "Skill browser",
      layout: "row",
      category: "record",
      tone: "normal",
      parameters: [{ key: "name", label: "Name", value: "browser" }],
      body: [{
        b: "paragraph",
        inline: [{ i: "text", text: "Open a browser." }],
      }],
    },
  });
  const skillStop = project("record", skill, "interval");
  assertEquals(skillStop.kind, "skill");
  assertEquals(skillStop.skill, {
    name: "browser",
    text: "Open a browser.",
    status: "completed",
  });
  const failure = context({
    kind: "external",
    id: "failure",
    name: "native/event",
    failure: {
      code: "fixture.failure",
      diagnosticID: "fixture",
      retry: "none",
      facts: { reason: "Could not start", recovery: "Open helper" },
    },
  });
  const errorStop = project("record", failure, "interval");
  assertEquals(errorStop.kind, "error");
  assertEquals(errorStop.detail, "Could not start");
  assertEquals(errorStop.records, [{
    messageID: "record",
    time: 42,
    part: failure.message.parts[0],
  }]);
  assertEquals(intervalRecordCategory(errorStop), undefined);
  const snapshot = context({
    kind: "external",
    id: "snapshot",
    name: "native/snapshot",
    activity: {
      kindLabel: "Snapshot",
      summary: { kind: "snapshot", noun: "snapshot", plural: "snapshots" },
      title: "Snapshot",
      layout: "row",
      category: "snapshots",
      tone: "normal",
      fold: true,
    },
  });
  assertEquals(
    intervalRecordCategory(project("record", snapshot, "interval")),
    "snapshots",
  );
});

Deno.test("isTurnPathChainRow and turnPathRowConnections link autonomous rows and break at user prompts", () => {
  const userReply: TranscriptReply = {
    key: "u1",
    firstID: "u1",
    lastID: "u1",
    messageIDs: ["u1"],
    segments: [],
    message: {
      id: "u1",
      sessionID: "s",
      role: "user",
      time: { created: 1 },
      parts: [],
    },
    revision: 1,
  };
  const assistantReply = (id: string): TranscriptReply => ({
    key: id,
    firstID: id,
    lastID: id,
    messageIDs: [id],
    segments: [],
    message: {
      id,
      sessionID: "s",
      role: "assistant",
      time: { created: 2, completed: 3 },
      agent: "build",
      model: { provider: "test", model: "test" },
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [],
    },
    revision: 1,
  });
  const permReply: TranscriptReply = {
    key: "perm1",
    firstID: "perm1",
    lastID: "perm1",
    messageIDs: ["perm1"],
    segments: [],
    message: {
      id: "perm1",
      sessionID: "s",
      role: "context",
      time: { created: 4 },
      parts: [{
        kind: "external",
        id: "perm1:record",
        name: "fixture/permission",
        activity: {
          kindLabel: "Permission",
          summary: {
            kind: "permission",
            noun: "permission",
            plural: "permissions",
          },
          title: "Permission once",
          layout: "row",
          category: "record",
          tone: "normal",
        },
      }],
    },
    revision: 1,
  };
  const permGroup: ActivityGroup = {
    key: "activity:perm1",
    members: ["perm1"],
    title: "1 permission",
    interval: true,
    silent: false,
    breakouts: [],
    revision: 1,
  };
  const replies = {
    u1: userReply,
    a1: assistantReply("a1"),
    perm1: permReply,
    a2: assistantReply("a2"),
    u2: { ...userReply, key: "u2" },
    a3: assistantReply("a3"),
  };
  const keys = ["u1", "a1", "activity:perm1", "a2", "u2", "a3"];
  const isChain = (key: string) =>
    isTurnPathChainRow({
      key,
      group: key === "activity:perm1" ? permGroup : undefined,
      reply: replies[key as keyof typeof replies],
      replies,
    });
  assertEquals(turnPathRowConnections(keys, 0, isChain), {
    connectAbove: false,
    connectBelow: false,
  });
  assertEquals(turnPathRowConnections(keys, 1, isChain), {
    connectAbove: false,
    connectBelow: true,
  });
  assertEquals(turnPathRowConnections(keys, 2, isChain), {
    connectAbove: true,
    connectBelow: true,
  });
  assertEquals(turnPathRowConnections(keys, 3, isChain), {
    connectAbove: true,
    connectBelow: false,
  });
  assertEquals(turnPathRowConnections(keys, 4, isChain), {
    connectAbove: false,
    connectBelow: false,
  });
  assertEquals(turnPathRowConnections(keys, 5, isChain), {
    connectAbove: false,
    connectBelow: false,
  });
});

Deno.test("turnPathRowConnectionsByKey links interval rows by rowKey even when group.key differs and on tail append", () => {
  const userReply: TranscriptReply = {
    key: "u1",
    firstID: "u1",
    lastID: "u1",
    messageIDs: ["u1"],
    segments: [],
    message: {
      id: "u1",
      sessionID: "s",
      role: "user",
      time: { created: 1 },
      parts: [],
    },
    revision: 1,
  };
  const assistantReply = (id: string, created: number): TranscriptReply => ({
    key: id,
    firstID: id,
    lastID: id,
    messageIDs: [id],
    segments: [],
    message: {
      id,
      sessionID: "s",
      role: "assistant",
      time: { created, completed: created + 1 },
      agent: "build",
      model: { provider: "test", model: "test" },
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [],
    },
    revision: 1,
  });
  const permReply: TranscriptReply = {
    key: "msg_perm_1",
    firstID: "msg_perm_1",
    lastID: "msg_perm_1",
    messageIDs: ["msg_perm_1"],
    segments: [],
    message: {
      id: "msg_perm_1",
      sessionID: "s",
      role: "context",
      time: { created: 4 },
      parts: [{
        kind: "external",
        id: "msg_perm_1:record",
        name: "fixture/permission",
        activity: {
          kindLabel: "Permission",
          summary: {
            kind: "permission",
            noun: "permission",
            plural: "permissions",
          },
          title: "Permission once",
          detail: "Write spine-proof.md",
          layout: "row",
          category: "record",
          tone: "normal",
          state: {
            key: "once",
            label: "once",
            facts: { active: false, terminal: true },
          },
        },
      }],
    },
    revision: 1,
  };
  const milestoneReply: TranscriptReply = {
    key: "msg_mile_1",
    firstID: "msg_mile_1",
    lastID: "msg_mile_1",
    messageIDs: ["msg_mile_1"],
    segments: [],
    message: {
      id: "msg_mile_1",
      sessionID: "s",
      role: "context",
      time: { created: 6 },
      parts: [{
        kind: "external",
        id: "msg_mile_1:record",
        name: "fixture/subagent",
        activity: {
          kindLabel: "Subagent result",
          summary: {
            kind: "subagent",
            noun: "helper finished",
            plural: "helpers finished",
          },
          entity: { label: "Junior", sessionID: "tstv1-child" },
          title: "finished",
          detail: "Verify milestone rail",
          layout: "row",
          category: "delegation",
          tone: "normal",
        },
      }],
    },
    revision: 1,
  };
  // Distinct rowKey vs group.key ("msg_perm_1" vs "activity:msg_perm_1").
  const permGroup: ActivityGroup = {
    key: "activity:msg_perm_1",
    members: ["msg_perm_1"],
    title: "1 permission",
    interval: true,
    silent: false,
    breakouts: [],
    revision: 1,
  };
  const milestoneGroup: ActivityGroup = {
    key: "activity:msg_mile_1",
    members: ["msg_mile_1"],
    title: "1 helper finished",
    interval: true,
    silent: false,
    breakouts: [],
    revision: 1,
  };
  const replies = {
    u1: userReply,
    a1: assistantReply("a1", 2),
    msg_perm_1: permReply,
    a2: assistantReply("a2", 5),
    msg_mile_1: milestoneReply,
    a3: assistantReply("a3", 7),
  };
  const groups = {
    msg_perm_1: permGroup,
    msg_mile_1: milestoneGroup,
  };

  // Before a reply streams in below the permission shield (at tail).
  assertEquals(
    turnPathRowConnectionsByKey({
      keys: ["u1", "a1", "msg_perm_1"],
      rowKey: "msg_perm_1",
      groups,
      replies,
    }),
    { connectAbove: true, connectBelow: false },
  );

  // After a reply streams in below the permission shield and a milestone follows.
  const keys = ["u1", "a1", "msg_perm_1", "a2", "msg_mile_1", "a3"];
  assertEquals(
    turnPathRowConnectionsByKey({
      keys,
      rowKey: "msg_perm_1",
      groups,
      replies,
    }),
    { connectAbove: true, connectBelow: true },
  );
  assertEquals(
    turnPathRowConnectionsByKey({
      keys,
      rowKey: "msg_mile_1",
      groups,
      replies,
    }),
    { connectAbove: true, connectBelow: true },
  );
  assertEquals(
    turnPathRowConnectionsByKey({
      keys,
      rowKey: "a2",
      groups,
      replies,
    }),
    { connectAbove: true, connectBelow: true },
  );
  assertEquals(
    turnPathRowConnectionsByKey({
      keys,
      rowKey: "a3",
      groups,
      replies,
    }),
    { connectAbove: true, connectBelow: false },
  );

  // Passing group.key ("activity:msg_perm_1") instead of rowKey misses the row.
  assertEquals(
    turnPathRowConnectionsByKey({
      keys,
      rowKey: permGroup.key,
      groups,
      replies,
    }),
    { connectAbove: false, connectBelow: false },
  );
});

Deno.test("projectIntervalStops collapses consecutive identical permission stops and surfaces real granted details", () => {
  const permReply = (
    id: string,
    created: number,
    options: {
      title?: string;
      detail?: string;
      stateKey?: string;
      parameters?: { key: string; label: string; value: string }[];
      source?: Extract<Part, { kind: "external" }>["source"];
    } = {},
  ): TranscriptReply => {
    const stateKey = options.stateKey ?? "once";
    const message: Message = {
      id,
      sessionID: "tstv1-s",
      role: "context",
      time: { created },
      parts: [{
        kind: "external",
        id: `${id}:outcome`,
        name: "fixture/request-outcome",
        ...(options.source ? { source: options.source } : {}),
        activity: {
          kindLabel: "Permission",
          summary: {
            kind: "permission",
            noun: "permission",
            plural: "permissions",
          },
          title: options.title ?? "Permission once",
          detail: options.detail ?? "external_directory",
          layout: "row",
          category: "record",
          tone: "normal",
          state: {
            key: stateKey,
            label: stateKey,
            facts: { active: false, terminal: true },
          },
          ...(options.parameters ? { parameters: options.parameters } : {}),
        },
      }],
    };
    return {
      key: id,
      firstID: id,
      lastID: id,
      messageIDs: [id],
      segments: [{ messageID: id, parts: message.parts }],
      message,
      revision: 1,
    };
  };

  // 1. 3 consecutive identical permission records with patterns in parameters
  // collapse into one "(3)" stop with unique granted paths and spanned timing.
  const p1 = permReply("p1", 1000, {
    parameters: [
      { key: "actor", label: "actor", value: "auto" },
      { key: "outcome", label: "outcome", value: "once" },
      {
        key: "patterns",
        label: "patterns",
        value: "/home/user/Documents/otk/*",
      },
      { key: "requestID", label: "requestID", value: "per_1" },
    ],
  });
  const p2 = permReply("p2", 1500, {
    parameters: [
      { key: "actor", label: "actor", value: "auto" },
      { key: "outcome", label: "outcome", value: "once" },
      {
        key: "patterns",
        label: "patterns",
        value: "/home/user/TemporaryFiles/otk/*",
      },
      { key: "requestID", label: "requestID", value: "per_2" },
    ],
  });
  const p3 = permReply("p3", 3000, {
    parameters: [
      { key: "actor", label: "actor", value: "auto" },
      { key: "outcome", label: "outcome", value: "once" },
      {
        key: "patterns",
        label: "patterns",
        value: "/home/user/Documents/otk/*",
      },
      { key: "requestID", label: "requestID", value: "per_3" },
    ],
  });
  const collapsed = projectIntervalStops(
    {
      key: "activity:p1",
      members: ["p1", "p2", "p3"],
      title: "3 permissions",
      interval: true,
      silent: false,
      breakouts: [],
      revision: 1,
    },
    { p1, p2, p3 },
  );
  assertEquals(collapsed, [{
    id: "activity:p1",
    kind: "permission-allowed",
    label: "Permission once · external_directory (3)",
    detail:
      "3 grants · /home/user/Documents/otk/*, /home/user/TemporaryFiles/otk/* · actor: auto · outcome: once",
    preview:
      "Permission once · external_directory (3) - 3 grants · /home/user/Documents/otk/*, /home/user/TemporaryFiles/otk/* · actor: auto · outcome: once",
    completion: false,
    memberIDs: ["p1", "p2", "p3"],
    records: [p1, p2, p3].map(({ message }) => ({
      messageID: message.id,
      time: message.time.created,
      part: message.parts[0],
    })),
    executionState: "completed",
    occurrenceCount: 3,
    startedAt: 1000,
    durationMs: 2000,
  }]);

  // 2. Historical already-persisted records without parameters.patterns extract
  // real granted paths from part.source request.resources / request.patterns.
  const h1 = permReply("h1", 5000, {
    parameters: [
      { key: "outcome", label: "outcome", value: "once" },
      { key: "requestID", label: "requestID", value: "hist_1" },
    ],
    source: {
      kind: "fixture/request-outcome",
      preview: JSON.stringify({
        event: { type: "permission.replied", data: { reply: "once" } },
        request: {
          action: "external_directory",
          resources: ["/home/user/Documents/otk/plans/*"],
        },
      }),
    },
  });
  const h2 = permReply("h2", 5000, {
    parameters: [
      { key: "outcome", label: "outcome", value: "once" },
      { key: "requestID", label: "requestID", value: "hist_2" },
    ],
    source: {
      kind: "fixture/request-outcome",
      payload: JSON.stringify({
        event: { type: "permission.replied", data: { reply: "once" } },
        request: {
          action: "external_directory",
          patterns: ["/home/user/Documents/otk/notes/*"],
        },
      }),
    },
  });
  const h3 = permReply("h3", 5000, {
    parameters: [
      { key: "outcome", label: "outcome", value: "once" },
      { key: "requestID", label: "requestID", value: "hist_3" },
    ],
    source: {
      kind: "fixture/request-outcome",
      preview: JSON.stringify({
        event: { type: "permission.replied", data: { reply: "once" } },
        request: {
          action: "external_directory",
          resources: ["/home/user/Documents/otk/plans/*"],
        },
      }),
    },
  });
  const historical = projectIntervalStops(
    {
      key: "activity:h1",
      members: ["h1", "h2", "h3"],
      title: "3 permissions",
      interval: true,
      silent: false,
      breakouts: [],
      revision: 1,
    },
    { h1, h2, h3 },
  );
  assertEquals(historical, [{
    id: "activity:h1",
    kind: "permission-allowed",
    label: "Permission once · external_directory (3)",
    detail:
      "3 grants · /home/user/Documents/otk/plans/*, /home/user/Documents/otk/notes/* · outcome: once",
    preview:
      "Permission once · external_directory (3) - 3 grants · /home/user/Documents/otk/plans/*, /home/user/Documents/otk/notes/* · outcome: once",
    completion: false,
    memberIDs: ["h1", "h2", "h3"],
    records: [h1, h2, h3].map(({ message }) => ({
      messageID: message.id,
      time: message.time.created,
      part: message.parts[0],
    })),
    executionState: "completed",
    occurrenceCount: 3,
    startedAt: 5000,
  }]);

  // 3. Non-identical or non-consecutive permissions remain separate in order.
  const rej = permReply("r1", 2000, {
    title: "Permission reject",
    detail: "bash",
    stateKey: "reject",
    parameters: [
      { key: "outcome", label: "outcome", value: "reject" },
      { key: "patterns", label: "patterns", value: "rm -rf /tmp/x" },
    ],
  });
  const mixed = projectIntervalStops(
    {
      key: "activity:mixed",
      members: ["p1", "p2", "r1", "p3"],
      title: "4 permissions",
      interval: true,
      silent: false,
      breakouts: [],
      revision: 1,
    },
    { p1, p2, r1: rej, p3 },
  );
  assertEquals(
    mixed.map((stop) => [stop.kind, stop.label]),
    [
      ["permission-allowed", "Permission once · external_directory (2)"],
      ["permission-rejected", "Permission reject · bash"],
      ["permission-allowed", "Permission once · external_directory"],
    ],
  );
  assertEquals(
    mixed[1].detail,
    "rm -rf /tmp/x · outcome: reject",
  );
  assertEquals(
    mixed[2].detail,
    "/home/user/Documents/otk/* · actor: auto · outcome: once",
  );
});

Deno.test("permissionStopTargets and permissionStopDetail extract parameters and historical source fallbacks", () => {
  const baseActivity = {
    kindLabel: "Permission",
    summary: {
      kind: "permission",
      noun: "permission",
      plural: "permissions",
    },
    title: "Permission once",
    detail: "external_directory",
    layout: "row" as const,
    category: "record" as const,
    tone: "normal" as const,
  };
  assertEquals(
    permissionStopTargets({
      ...baseActivity,
      parameters: [
        {
          key: "patterns",
          label: "patterns",
          value: '["/x/*", "/y/*", "/x/*"]',
        },
      ],
    }),
    ["/x/*", "/y/*"],
  );
  assertEquals(
    permissionStopTargets(baseActivity, {
      kind: "fixture/request-outcome",
      preview: JSON.stringify({
        request: { resources: ["/z/*"] },
      }),
    }),
    ["/z/*"],
  );
  assertEquals(
    permissionStopTargets(baseActivity, {
      kind: "fixture/request-outcome",
      preview: "Not JSON text",
    }),
    [],
  );
  assertEquals(
    permissionStopDetail([{
      activity: {
        ...baseActivity,
        parameters: [{ key: "actor", label: "actor", value: "manual" }],
      },
      source: {
        kind: "fixture/request-outcome",
        preview: JSON.stringify({
          event: { data: { reply: "once" } },
          request: { resources: ["/srv/data/*"] },
        }),
      },
    }]),
    "/srv/data/* · actor: manual · outcome: once",
  );
  assertEquals(
    permissionStopDetail([{ activity: baseActivity }]),
    "external_directory",
  );
});

Deno.test("skillStopPayload, turnPathRunStop, and projectReplyTurnPath classify structured, text, fallback, pending, and failed skill runs", () => {
  const structuredPart: Part = {
    kind: "tool",
    id: "p-skill-struct",
    call: {
      tool: "skill",
      callID: "c-skill-struct",
      name: "git-commit-hygiene",
      status: "completed",
      time: { start: 1000, end: 1200 },
      outputContent: {
        kind: "skill",
        text: "# Git Commit Hygiene\n\nKeep commit messages brief.",
        directory: "/repo/skills/git-commit-hygiene",
        paths: ["/repo/skills/git-commit-hygiene/SKILL.md"],
      },
    },
  };
  const textPart: Part = {
    kind: "tool",
    id: "p-skill-text",
    call: {
      tool: "skill",
      callID: "c-skill-text",
      name: "ui-design",
      status: "completed",
      time: { start: 1300, end: 1450 },
      outputContent: {
        kind: "text",
        text: "# UI Design\n\nUniform padding.",
      },
    },
  };
  const rawFallbackPart: Part = {
    kind: "tool",
    id: "p-skill-raw",
    call: {
      tool: "skill",
      callID: "c-skill-raw",
      name: "plan-fidelity",
      status: "completed",
      time: { start: 1500, end: 1600 },
      output: "# Plan Fidelity\n\nResearch first.",
    },
  };
  const pendingPart: Part = {
    kind: "tool",
    id: "p-skill-pending",
    call: {
      tool: "skill",
      callID: "c-skill-pending",
      name: "systematic-debugging",
      status: "running",
      time: { start: 1700 },
    },
  };
  const failedPart: Part = {
    kind: "tool",
    id: "p-skill-fail",
    call: {
      tool: "skill",
      callID: "c-skill-fail",
      name: "missing-skill",
      status: "error",
      error: "Skill not found",
      time: { start: 1800, end: 1900 },
    },
  };
  const readPart: Part = {
    kind: "tool",
    id: "p-read",
    call: {
      tool: "read",
      callID: "c-read",
      path: "/repo/README.md",
      loaded: [],
      status: "completed",
      time: { start: 1950, end: 2000 },
    },
  };
  const prosePart: Part = {
    kind: "text",
    id: "p-prose",
    synthetic: false,
    blocks: [],
  };
  const partsByID = new Map<string, Part>([
    structuredPart,
    textPart,
    rawFallbackPart,
    pendingPart,
    failedPart,
    readPart,
    prosePart,
  ].map((part) => [part.id, part]));

  const structRun = run({
    key: "r-skill-struct",
    label: "Load skill git-commit-hygiene",
    partIDs: ["p-skill-struct"],
    start: 1000,
    end: 1200,
  });
  assertEquals(skillStopPayload(structRun, partsByID), {
    name: "git-commit-hygiene",
    text: "# Git Commit Hygiene\n\nKeep commit messages brief.",
    directory: "/repo/skills/git-commit-hygiene",
    paths: ["/repo/skills/git-commit-hygiene/SKILL.md"],
    status: "completed",
  });
  assertEquals(turnPathRunStop("reply:u1", structRun, partsByID), {
    id: "reply:u1:run:r-skill-struct",
    kind: "skill",
    label: "git-commit-hygiene",
    preview: "Load skill git-commit-hygiene",
    runKey: "r-skill-struct",
    skill: {
      name: "git-commit-hygiene",
      text: "# Git Commit Hygiene\n\nKeep commit messages brief.",
      directory: "/repo/skills/git-commit-hygiene",
      paths: ["/repo/skills/git-commit-hygiene/SKILL.md"],
      status: "completed",
    },
    executionState: "completed",
    occurrenceCount: 1,
    startedAt: 1000,
    durationMs: 200,
  });

  // outputContent kind="text" and raw call.output fallbacks.
  assertEquals(
    skillStopPayload(
      run({ key: "r-text", partIDs: ["p-skill-text"] }),
      partsByID,
    ),
    {
      name: "ui-design",
      text: "# UI Design\n\nUniform padding.",
      status: "completed",
    },
  );
  assertEquals(
    skillStopPayload(
      run({ key: "r-raw", partIDs: ["p-skill-raw"] }),
      partsByID,
    ),
    {
      name: "plan-fidelity",
      text: "# Plan Fidelity\n\nResearch first.",
      status: "completed",
    },
  );

  // Pending/running skill call still emits kind="skill" with empty text + live status.
  const pendingRun = run({
    key: "r-pending",
    label: "Load skill systematic-debugging",
    partIDs: ["p-skill-pending"],
    live: true,
    start: 1700,
  });
  assertEquals(skillStopPayload(pendingRun, partsByID), {
    name: "systematic-debugging",
    text: "",
    status: "running",
  });

  // Failed skill call must NOT classify as "skill"; stays red "error" stop.
  const failedSkillRun = run({
    key: "r-skill-fail",
    label: "Load skill missing-skill",
    partIDs: ["p-skill-fail"],
    failed: true,
    failureReason: "Skill not found",
    start: 1800,
    end: 1900,
  });
  assertEquals(skillStopPayload(failedSkillRun, partsByID), undefined);
  assertEquals(turnPathErrorStop("reply:u1", failedSkillRun).kind, "error");

  // Non-skill and multi-part runs do not carry a single skill payload.
  assertEquals(
    skillStopPayload(run({ key: "r-read", partIDs: ["p-read"] }), partsByID),
    undefined,
  );
  assertEquals(
    skillStopPayload(
      run({ key: "r-multi", partIDs: ["p-skill-struct", "p-skill-text"] }),
      partsByID,
    ),
    undefined,
  );

  // Failed skill calls are inspectable errors, not fatal agent execution errors.
  const path = projectReplyTurnPath({
    ownerID: "reply:u1",
    segments: [{
      messageID: "a1",
      parts: [
        structuredPart,
        readPart,
        prosePart,
        rawFallbackPart,
        failedPart,
      ],
    }],
    runs: [
      structRun,
      run({ key: "r-read", label: "Read README.md", partIDs: ["p-read"] }),
      run({
        key: "r-raw",
        label: "Load skill plan-fidelity",
        partIDs: ["p-skill-raw"],
      }),
      failedSkillRun,
    ],
    showWorkStrip: true,
  });
  assertEquals(path.before.map((s) => [s.kind, s.label]), [
    ["skill", "git-commit-hygiene"],
    ["tool-read", "Read README.md"],
  ]);
  assertEquals(path.after.map((s) => [s.kind, s.label]), [
    ["skill", "plan-fidelity"],
    ["error", "Load skill missing-skill"],
  ]);
});

Deno.test("skillEmptyMessage distinguishes loading from empty skill calls", () => {
  assertEquals(
    skillEmptyMessage("pending"),
    "Skill content is still loading.",
  );
  assertEquals(
    skillEmptyMessage("running"),
    "Skill content is still loading.",
  );
  assertEquals(skillEmptyMessage("completed"), "No skill content returned.");
  assertEquals(skillEmptyMessage("error"), "No skill content returned.");
});

Deno.test("projectReplyTurnPath coalesces consecutive skills on either side of prose", async () => {
  function skill(name: string): Part {
    return {
      kind: "tool",
      id: name,
      call: {
        tool: "skill",
        callID: name,
        name,
        output: `Instructions for ${name}.`,
        status: "completed",
        time: {},
      },
    };
  }
  const parts: Part[] = [
    skill("a"),
    skill("b"),
    skill("c"),
    { kind: "text", id: "prose", synthetic: false, blocks: [] },
    skill("d"),
    skill("e"),
    { kind: "meta", id: "tool" },
    skill("f"),
  ];
  const path = projectReplyTurnPath({
    ownerID: "reply",
    segments: [{ messageID: "reply", parts }],
    runs: [
      run({ key: "a", partIDs: ["a"], start: 30, end: 34 }),
      run({ key: "b", partIDs: ["b"], start: 20, end: 27 }),
      run({ key: "c", partIDs: ["c"], start: 40, end: 40 }),
      run({ key: "d", partIDs: ["d"], start: 50 }),
      run({ key: "e", partIDs: ["e"], start: 40, end: 45 }),
      run({ key: "tool", partIDs: ["tool"] }),
      run({ key: "f", partIDs: ["f"] }),
    ],
  });
  assertEquals(path.before, [{
    id: "reply:run:a",
    kind: "skill",
    label: "a, b, c",
    preview: "Load skills a, b, c",
    skills: ["a", "b", "c"].map((name) => ({
      name,
      text: `Instructions for ${name}.`,
      status: "completed" as const,
    })),
    executionState: "completed",
    occurrenceCount: 3,
    startedAt: 20,
    durationMs: 11,
  }]);
  const [pair, tool, single] = path.after;
  assertEquals(path.after.map((stop) => stop.label), [
    "d, e",
    "Used 1 Shell",
    "f",
  ]);
  assertEquals(pair.startedAt, 40);
  assertEquals(pair.durationMs, undefined);
  assertEquals(single.skill?.name, "f");
  assertEquals(single.preview, "Load skill f");

  const { coalesceSkillStops } = await import("../components/turn-path.ts");
  assertEquals(coalesceSkillStops([tool, single]), [tool, single]);
});

Deno.test("equalTurnPathConnections compares row link flags by value and turnPathStopAction invokes live callbacks", async () => {
  assertEquals(
    equalTurnPathConnections(
      { connectAbove: true, connectBelow: false },
      { connectAbove: true, connectBelow: false },
    ),
    true,
  );
  assertEquals(
    equalTurnPathConnections(
      { connectAbove: true, connectBelow: false },
      { connectAbove: false, connectBelow: false },
    ),
    false,
  );
  assertEquals(
    equalTurnPathConnections(
      { connectAbove: false, connectBelow: true },
      { connectAbove: false, connectBelow: false },
    ),
    false,
  );

  const calls: string[] = [];
  let handler = () => calls.push("first");
  const action = turnPathStopAction(() => handler());
  assertEquals(action.availability(), { available: true });
  assertEquals(await action.run(), { kind: "shown" });
  handler = () => calls.push("second");
  assertEquals(await action.run(), { kind: "shown" });
  assertEquals(calls, ["first", "second"]);
});

Deno.test("projectReplyTurnPath preserves collapsed tool and skill identities for lazy hydration", () => {
  const collapsedBash: Part = {
    kind: "tool",
    id: "p-bash",
    call: {
      tool: "bash",
      callID: "c-bash",
      status: "completed",
      command: "deno test",
      output: "",
      collapsed: true,
      detailBytes: 4096,
      time: { start: 10, end: 20 },
    },
  };
  const collapsedSkill: Part = {
    kind: "tool",
    id: "p-skill",
    call: {
      tool: "skill",
      callID: "c-skill",
      name: "otk-vm",
      status: "completed",
      collapsed: true,
      detailBytes: 8192,
      time: { start: 21, end: 25 },
    },
  };
  const prose: Part = {
    kind: "text",
    id: "p-text",
    synthetic: false,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text: "Done." }] }],
  };
  const path = projectReplyTurnPath({
    ownerID: "reply:m1",
    segments: [
      { messageID: "m-seg-1", parts: [collapsedBash] },
      { messageID: "m-seg-2", parts: [collapsedSkill, prose] },
    ],
    runs: [
      run({ key: "r-bash", label: "Run deno test", partIDs: ["p-bash"] }),
      run({ key: "r-skill", label: "Load skill otk-vm", partIDs: ["p-skill"] }),
    ],
  });
  assertEquals(path.before.length, 2);
  assertEquals(path.before[0].collapsedParts, [
    { messageID: "m-seg-1", partID: "p-bash" },
  ]);
  assertEquals(path.before[1].kind, "skill");
  assertEquals(path.before[1].skill, {
    name: "otk-vm",
    text: "",
    status: "completed",
    collapsed: true,
    messageID: "m-seg-2",
    partID: "p-skill",
  });
});

Deno.test("outgoing user-sent intervals never project onto the assistant turn-path spine or link chain rows", async () => {
  const { isFoldableIntervalRow } = await import("@otk/client");
  const assistantReply = (id: string): TranscriptReply => ({
    key: id,
    firstID: id,
    lastID: id,
    messageIDs: [id],
    segments: [],
    message: {
      id,
      sessionID: "s",
      role: "assistant",
      time: { created: 1, completed: 2 },
      agent: "build",
      model: { provider: "test", model: "test" },
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [],
    },
    revision: 1,
  });
  const shellReply = (
    id: string,
    outgoing: boolean,
    tone: "normal" | "error" = "normal",
  ): TranscriptReply => ({
    key: id,
    firstID: id,
    lastID: id,
    messageIDs: [id],
    segments: [],
    message: {
      id,
      sessionID: "s",
      role: "context",
      time: { created: 3 },
      parts: [{
        kind: "external",
        id: `${id}:record`,
        name: outgoing ? "fixture/shell" : "fixture/synthetic",
        activity: {
          kindLabel: outgoing ? "User shell" : "Shell result",
          summary: { kind: "shell", noun: "shell", plural: "shells" },
          title: outgoing ? "You ran shell" : "Shell",
          detail: outgoing ? "! pwd" : "deno test",
          layout: "row",
          category: outgoing ? "outgoing" : "record",
          ...(outgoing ? { direction: "outgoing" as const } : {}),
          tone,
          state: {
            key: "completed",
            label: "completed",
            facts: { active: false, terminal: true },
          },
        },
      }],
    },
    revision: 1,
  });

  const userShell = shellReply("u_shell", true, "error");
  const userShellOk = shellReply("u_shell_ok", true, "normal");
  const modelShell = shellReply("m_shell", false, "normal");
  const replies: Record<string, TranscriptReply> = {
    a1: assistantReply("a1"),
    u_shell: userShell,
    u_shell_ok: userShellOk,
    m_shell: modelShell,
    a2: assistantReply("a2"),
  };

  const outgoingGroup: ActivityGroup = {
    key: "activity:u_shell",
    members: ["u_shell"],
    title: "",
    failureTitle: "1 failed",
    interval: true,
    silent: false,
    breakouts: ["u_shell"],
    direction: "outgoing",
    category: "outgoing",
    revision: 1,
  };
  // Even without group.direction populated, member-level direction guards against spine capture.
  const outgoingMemberOnlyGroup: ActivityGroup = {
    key: "activity:u_shell_ok",
    members: ["u_shell_ok"],
    title: "1 shell",
    interval: true,
    silent: false,
    breakouts: [],
    revision: 1,
  };
  const modelShellGroup: ActivityGroup = {
    key: "activity:m_shell",
    members: ["m_shell"],
    title: "1 shell",
    interval: true,
    silent: false,
    breakouts: [],
    revision: 1,
  };

  assertEquals(isOutgoingActivityGroup(outgoingGroup, replies), true);
  assertEquals(isOutgoingActivityGroup(outgoingMemberOnlyGroup, replies), true);
  assertEquals(isOutgoingActivityGroup(modelShellGroup, replies), false);

  assertEquals(projectIntervalStops(outgoingGroup, replies), []);
  assertEquals(projectIntervalStops(outgoingMemberOnlyGroup, replies), []);
  assertEquals(
    projectMilestoneStop(outgoingMemberOnlyGroup, replies),
    undefined,
  );
  assertEquals(isFoldableIntervalRow(outgoingMemberOnlyGroup, replies), false);

  // Model-initiated background shell job still renders on the assistant spine.
  assertEquals(
    projectIntervalStops(modelShellGroup, replies).map((s) => s.kind),
    ["finish"],
  );
  assertEquals(projectMilestoneStop(modelShellGroup, replies)?.kind, "finish");

  const groups = {
    "activity:u_shell": outgoingGroup,
    "activity:m_shell": modelShellGroup,
  };
  assertEquals(
    isTurnPathChainRow({
      key: "activity:u_shell",
      group: outgoingGroup,
      replies,
    }),
    false,
  );
  assertEquals(
    isTurnPathChainRow({
      key: "activity:m_shell",
      group: modelShellGroup,
      replies,
    }),
    true,
  );

  // Outgoing user shell breaks the left spine between a1 and a2.
  const keys = ["a1", "activity:u_shell", "a2"];
  assertEquals(
    turnPathRowConnectionsByKey({ keys, rowKey: "a1", groups, replies }),
    { connectAbove: false, connectBelow: false },
  );
  assertEquals(
    turnPathRowConnectionsByKey({
      keys,
      rowKey: "activity:u_shell",
      groups,
      replies,
    }),
    { connectAbove: false, connectBelow: false },
  );
  assertEquals(
    turnPathRowConnectionsByKey({ keys, rowKey: "a2", groups, replies }),
    { connectAbove: false, connectBelow: false },
  );

  // Model background shell keeps the assistant spine continuous between a1 and a2.
  const modelKeys = ["a1", "activity:m_shell", "a2"];
  assertEquals(
    turnPathRowConnectionsByKey({
      keys: modelKeys,
      rowKey: "activity:m_shell",
      groups,
      replies,
    }),
    { connectAbove: true, connectBelow: true },
  );
});

Deno.test("2.408: projectReplyTurnPath and turnPathRunStops project in-turn system and permission records with shields, event dot, (N) coalescing, and full NativeSource records", () => {
  const sysPart: Part = {
    kind: "external",
    id: "sys1:record",
    name: "fixture/system",
    source: {
      kind: "fixture/system",
      preview: "Instructions updated body",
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
  };
  const permPart = (id: string, pattern: string, outcome = "once"): Part => ({
    kind: "external",
    id: `${id}:outcome`,
    name: "fixture/request-outcome",
    source: {
      kind: "fixture/request-outcome",
      payload: JSON.stringify({
        event: { data: { reply: outcome, actor: "user" } },
        request: { action: "external_directory", patterns: [pattern] },
      }),
    },
    activity: {
      kindLabel: "Permission",
      summary: {
        kind: "permission",
        noun: "permission",
        plural: "permissions",
      },
      title: `Permission ${outcome}`,
      detail: "external_directory",
      layout: "row",
      category: "record",
      tone: "normal",
      state: {
        key: outcome,
        label: outcome,
        facts: { active: false, terminal: true },
      },
      parameters: [
        { key: "actor", label: "actor", value: "user" },
        { key: "outcome", label: "outcome", value: outcome },
        { key: "patterns", label: "patterns", value: pattern },
      ],
    },
  });
  const p1 = permPart("per1", "/docs/a");
  const p2 = permPart("per2", "/docs/b");
  const pReject = permPart("per3", "/etc/secret", "reject");
  const toolPart: Part = {
    kind: "tool",
    id: "t1",
    call: {
      tool: "read",
      callID: "t1",
      status: "completed",
      path: "README.md",
      loaded: [],
      time: { start: 100, end: 110 },
    },
  };
  const path = projectReplyTurnPath({
    ownerID: "reply:u1",
    segments: [
      { messageID: "a1", created: 100, parts: [toolPart] },
      { messageID: "sys1", created: 120, parts: [sysPart] },
      { messageID: "per1", created: 130, parts: [p1] },
      { messageID: "per2", created: 140, parts: [p2] },
      { messageID: "per3", created: 150, parts: [pReject] },
    ],
    runs: [
      run({ key: "t1", label: "Read README.md", partIDs: ["t1"] }),
      run({ key: "sys1:record", label: "System", partIDs: ["sys1:record"] }),
      run({
        key: "per1:outcome",
        label: "Permission 3 permissions",
        partIDs: ["per1:outcome", "per2:outcome", "per3:outcome"],
      }),
    ],
    showWorkStrip: true,
  });
  assertEquals(path.before.map((s) => [s.kind, s.label]), [
    ["tool-read", "Read README.md"],
    ["event", "System · Instructions updated"],
    ["permission-allowed", "Permission once · external_directory (2)"],
    ["permission-rejected", "Permission reject · external_directory"],
  ]);
  // Full NativeSource records are preserved on every absorbed stop (Directive 1).
  assertEquals(path.before[1].records?.length, 1);
  assertEquals(path.before[1].records?.[0].messageID, "sys1");
  assertEquals(
    path.before[1].records?.[0].part.kind === "external" &&
      path.before[1].records?.[0].part.source?.preview,
    "Instructions updated body",
  );
  assertEquals(path.before[2].records?.map((r) => r.messageID), [
    "per1",
    "per2",
  ]);
  assertEquals(
    path.before[2].detail,
    "2 grants · /docs/a, /docs/b · actor: user · outcome: once",
  );
  assertEquals(path.before[3].records?.map((r) => r.messageID), ["per3"]);

  // Direct turnPathRunStops and coalesceTurnPathStops match.
  const partsByID = new Map<string, Part>([
    ["per1:outcome", p1],
    ["per2:outcome", p2],
  ]);
  const msgIDs = new Map([
    ["per1:outcome", "per1"],
    ["per2:outcome", "per2"],
  ]);
  const stops = turnPathRunStops(
    "reply:u1",
    run({ key: "per1:outcome", partIDs: ["per1:outcome", "per2:outcome"] }),
    partsByID,
    msgIDs,
  );
  assertEquals(stops.length, 1);
  assertEquals(stops[0].kind, "permission-allowed");
  assertEquals(stops[0].label, "Permission once · external_directory (2)");
  assertEquals(coalesceTurnPathStops(stops), stops);
});

Deno.test("2.464: projectReplyEndStop, replyEndBeadClick, and hasVisibleRunStatus govern tail anchors and run status", () => {
  assertEquals(
    projectReplyEndStop({
      ownerID: "reply:1",
      showWorkStrip: true,
      workSummary: " 2 actions ",
      startedAt: 1000,
      durationMs: 400,
    }),
    {
      id: "reply:1:end",
      kind: "end",
      label: "Work log",
      preview: "Turn path - 2 actions",
      startedAt: 1000,
      durationMs: 400,
    },
  );
  assertEquals(
    projectReplyEndStop({
      ownerID: "reply:2",
      showWorkStrip: true,
      workSummary: "   ",
      workActionText: "1 tool",
    }),
    {
      id: "reply:2:end",
      kind: "end",
      label: "Work log",
      preview: "Turn path - Work log - 1 tool",
    },
  );
  assertEquals(
    projectReplyEndStop({
      ownerID: "reply:3",
      showWorkStrip: true,
    }),
    {
      id: "reply:3:end",
      kind: "end",
      label: "Work log",
      preview: "Turn path - Open turn work log",
    },
  );
  for (const isTailRun of [undefined, true] as const) {
    assertEquals(
      projectReplyEndStop({
        ownerID: "reply:tail",
        isTailRun,
        showWorkStrip: false,
        startedAt: 2000,
      }),
      {
        id: "reply:tail:end",
        kind: "end",
        label: "End of reply",
        preview: "End of reply",
        startedAt: 2000,
      },
    );
  }
  assertEquals(
    projectReplyEndStop({
      ownerID: "reply:mid",
      isTailRun: false,
      showWorkStrip: false,
    }),
    undefined,
  );
  assertEquals(
    projectReplyEndStop({
      ownerID: "reply:mid-work",
      isTailRun: false,
      showWorkStrip: true,
      workSummary: "3 actions",
    }),
    {
      id: "reply:mid-work:end",
      kind: "end",
      label: "Work log",
      preview: "Turn path - 3 actions",
    },
  );

  const openWork = () => {};
  assertEquals(replyEndBeadClick(true, openWork), openWork);
  assertEquals(replyEndBeadClick(true, undefined), undefined);
  assertEquals(replyEndBeadClick(false, openWork), undefined);
  assertEquals(replyEndBeadClick(false, undefined), undefined);
  assertEquals(replyEndBeadClick(undefined, openWork), undefined);
  assertEquals(replyEndBeadClick(undefined, undefined), undefined);

  assertEquals(hasVisibleRunStatus({ state: "retrying" }), true);
  assertEquals(hasVisibleRunStatus({ state: "failed" }), true);
  assertEquals(hasVisibleRunStatus({ state: "running" }), false);
  assertEquals(hasVisibleRunStatus({ state: "done" }), false);
  assertEquals(hasVisibleRunStatus(undefined), false);
});

Deno.test("2.464: replySpineTopology owns vertical connectivity across all reply rows without dangling rails", () => {
  // Plain 1-call tail reply (reply -> end).
  const plain = replySpineTopology({
    beforeCount: 0,
    hasReplyRow: true,
    afterCount: 0,
    questionCount: 0,
    endFailedCount: 0,
    hasRunLine: false,
    hasEndRow: true,
  });
  assertEquals(plain.reply, {
    first: true,
    last: false,
    connectAbove: false,
    connectBelow: true,
    tailMessageGap: false,
  });
  assertEquals(plain.end, {
    first: false,
    last: true,
    connectAbove: true,
    connectBelow: false,
    tailMessageGap: false,
  });
  assertEquals(plain.hasAnyRow, true);

  // Plain 1-call tail reply with external connectBelow.
  const plainBelow = replySpineTopology({
    connectBelow: true,
    beforeCount: 0,
    hasReplyRow: true,
    afterCount: 0,
    questionCount: 0,
    endFailedCount: 0,
    hasRunLine: false,
    hasEndRow: true,
  });
  assertEquals(plainBelow.reply.tailMessageGap, false);
  assertEquals(plainBelow.end, {
    first: false,
    last: false,
    connectAbove: true,
    connectBelow: true,
    tailMessageGap: true,
  });

  // Zero-prose failed/retrying 1-call tail reply: zero dangling upward rail.
  const zeroProseFailed = replySpineTopology({
    beforeCount: 0,
    hasReplyRow: false,
    afterCount: 0,
    questionCount: 0,
    endFailedCount: 0,
    hasRunLine: true,
    hasEndRow: true,
  });
  assertEquals(zeroProseFailed.runLine, {
    first: true,
    last: false,
    connectAbove: false,
    connectBelow: true,
    tailMessageGap: false,
    rail: false,
  });
  assertEquals(zeroProseFailed.end, {
    first: true,
    last: true,
    connectAbove: false,
    connectBelow: false,
    tailMessageGap: false,
  });

  // Prose + failed/retrying tail reply: runLine bridges reply -> end with passthrough rail.
  const proseFailed = replySpineTopology({
    beforeCount: 0,
    hasReplyRow: true,
    afterCount: 0,
    questionCount: 0,
    endFailedCount: 0,
    hasRunLine: true,
    hasEndRow: true,
  });
  assertEquals(proseFailed.reply.first, true);
  assertEquals(proseFailed.reply.last, false);
  assertEquals(proseFailed.runLine, {
    first: false,
    last: false,
    connectAbove: true,
    connectBelow: true,
    tailMessageGap: false,
    rail: true,
  });
  assertEquals(proseFailed.end, {
    first: false,
    last: true,
    connectAbove: true,
    connectBelow: false,
    tailMessageGap: false,
  });

  // Zero-prose single question slice (tail).
  const singleQuestionTail = replySpineTopology({
    beforeCount: 0,
    hasReplyRow: false,
    afterCount: 0,
    questionCount: 1,
    endFailedCount: 0,
    hasRunLine: false,
    hasEndRow: true,
  });
  assertEquals(singleQuestionTail.questions, [{
    first: true,
    last: false,
    connectAbove: false,
    connectBelow: true,
    tailMessageGap: false,
  }]);
  assertEquals(singleQuestionTail.end, {
    first: false,
    last: true,
    connectAbove: true,
    connectBelow: false,
    tailMessageGap: false,
  });

  // Zero-prose multi-question non-tail slice with connectBelow.
  const multiQuestionNonTail = replySpineTopology({
    connectBelow: true,
    beforeCount: 0,
    hasReplyRow: false,
    afterCount: 0,
    questionCount: 2,
    endFailedCount: 0,
    hasRunLine: false,
    hasEndRow: false,
  });
  assertEquals(multiQuestionNonTail.questions, [
    {
      first: true,
      last: false,
      connectAbove: false,
      connectBelow: true,
      tailMessageGap: false,
    },
    {
      first: false,
      last: false,
      connectAbove: true,
      connectBelow: true,
      tailMessageGap: true,
    },
  ]);

  // Full chain: before + reply + after + question + endFailedRuns + runLine + end with connectBelow.
  const fullChain = replySpineTopology({
    connectBelow: true,
    beforeCount: 1,
    hasReplyRow: true,
    afterCount: 1,
    questionCount: 1,
    endFailedCount: 2,
    hasRunLine: true,
    hasEndRow: true,
  });
  assertEquals(fullChain.before, {
    first: true,
    last: false,
    connectAbove: false,
    connectBelow: true,
    tailMessageGap: false,
  });
  assertEquals(fullChain.reply, {
    first: false,
    last: false,
    connectAbove: true,
    connectBelow: true,
    tailMessageGap: false,
  });
  assertEquals(fullChain.after, {
    first: false,
    last: false,
    connectAbove: true,
    connectBelow: true,
    tailMessageGap: false,
  });
  assertEquals(fullChain.questions, [{
    first: false,
    last: false,
    connectAbove: true,
    connectBelow: true,
    tailMessageGap: false,
  }]);
  assertEquals(fullChain.endFailedRuns, [
    {
      first: false,
      last: false,
      connectAbove: true,
      connectBelow: true,
      tailMessageGap: false,
    },
    {
      first: false,
      last: false,
      connectAbove: true,
      connectBelow: true,
      tailMessageGap: false,
    },
  ]);
  assertEquals(fullChain.runLine, {
    first: false,
    last: false,
    connectAbove: true,
    connectBelow: true,
    tailMessageGap: false,
    rail: true,
  });
  assertEquals(fullChain.end, {
    first: false,
    last: false,
    connectAbove: true,
    connectBelow: true,
    tailMessageGap: true,
  });
});

Deno.test("2.464: questionSliceSpine propagates tail ownership and inter-slice continuity", () => {
  assertEquals(
    questionSliceSpine({
      index: 0,
      count: 1,
      parentIsTailRun: true,
      connectAbove: true,
      connectBelow: false,
    }),
    { isTailRun: true, connectAbove: true, connectBelow: false },
  );
  assertEquals(
    questionSliceSpine({
      index: 0,
      count: 1,
      parentIsTailRun: false,
      connectAbove: false,
      connectBelow: true,
    }),
    { isTailRun: false, connectAbove: false, connectBelow: true },
  );
  assertEquals(
    [0, 1, 2].map((index) =>
      questionSliceSpine({
        index,
        count: 3,
        parentIsTailRun: true,
        connectAbove: false,
        connectBelow: false,
      })
    ),
    [
      { isTailRun: false, connectAbove: false, connectBelow: true },
      { isTailRun: false, connectAbove: true, connectBelow: true },
      { isTailRun: true, connectAbove: true, connectBelow: false },
    ],
  );
  assertEquals(
    [0, 1, 2].map((index) =>
      questionSliceSpine({
        index,
        count: 3,
        parentIsTailRun: false,
        connectAbove: true,
        connectBelow: true,
      })
    ),
    [
      { isTailRun: false, connectAbove: true, connectBelow: true },
      { isTailRun: false, connectAbove: true, connectBelow: true },
      { isTailRun: false, connectAbove: true, connectBelow: true },
    ],
  );
});
