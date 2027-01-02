// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
} from "@std/assert";
import {
  createTranscriptProjection,
  isToolCallLive,
  projectQuestionTranscript,
  projectReplyTurnPath,
  type RetryEvidence,
  selectExecutionStoppingFailures,
  toolFailureEvidence,
  type TranscriptReply,
} from "@otk/client";
import { DEFAULT_PREFS, type ExternalCall, type Part } from "@otk/protocol";
import {
  type PartPresentation,
  PartRegistry,
  ToolRegistry,
} from "../registries/renderers.ts";
import ts from "typescript";
import {
  createWorkModel,
  projectSliceWorkInput,
  WORK_STRIP_MAX_SEGMENTS,
  workAttempts,
  workRuns,
  workSegmentKey,
} from "../components/work-log.ts";
import { relativeTarget } from "../components/tools/paths.ts";
import { blocksText } from "../components/parts/text.ts";
import { unknownPartPresentation } from "../components/parts/unknown-part.ts";

Deno.test("Work log orders attempts and retains the scheduled Source instead of duplicating an assistant retry", () => {
  const evidence = (number: number, scheduled: boolean): RetryEvidence => {
    const messageID = `${scheduled ? "event" : "assistant"}-${number}`;
    return {
      number,
      cause: `Cause ${number}`,
      scheduled,
      messageID,
      part: {
        id: `${messageID}:part`,
        kind: "external",
        name: "retry",
        source: { kind: "native/retry", ref: messageID },
      },
    };
  };
  const rows = workAttempts([
    evidence(2, true),
    evidence(1, true),
    evidence(1, false),
  ], {
    state: "failed",
    at: 3,
    turnID: "prompt",
    cause: "Final cause",
  });
  assertEquals(
    rows.map(({ part }) => [part.activity.title, part.activity.detail]),
    [
      ["Attempt 1", "Cause 1"],
      ["Attempt 2", "Cause 2"],
      ["Attempt 3", "Final cause"],
    ],
  );
  assertEquals(rows[0].messageID, "event-1");
  assertEquals(rows[0].part.source?.ref, "event-1");
  const recovered = workRuns({
    ...workFixture(),
    terminal: true,
    now: 3,
    retryEvidence: [evidence(1, true)],
    runStatus: { state: "done", at: 3, turnID: "prompt" },
  });
  assertEquals(recovered.showStrip, true);
  assertEquals(recovered.selectable, true);
  assertEquals(recovered.segments, []);
  assertEquals(recovered.failed, []);
  assertEquals(recovered.virtualKeys, ["run-attempts"]);
});

function workFixture() {
  const parts: Part[] = [];
  const facts = new Map<string, PartPresentation>();
  let cursor = 0;
  function add(part: Part, value?: PartPresentation) {
    parts.push(part);
    if (value) facts.set(part.id, value);
  }
  function action(
    id: string,
    label: string,
    duration: number,
    run?: Partial<NonNullable<PartPresentation["run"]>>,
  ) {
    add({ kind: "meta", id }, {
      work: { start: cursor, end: cursor + duration },
      run: { label, ...run },
    });
    cursor += duration;
  }
  function step(n: number, thinking: number, actions: () => void) {
    add({ kind: "step", id: `step-${n}-start`, phase: "start" });
    action(`thought-${n}`, "Thought", thinking, { lane: "thinking" });
    actions();
    add({ kind: "step", id: `step-${n}-finish`, phase: "finish" });
  }
  const presentation = (part: Part) =>
    facts.get(part.id) ?? unknownPartPresentation(part);
  return { parts, add, action, step, facts, presentation };
}

const readFacts = {
  merge: { key: "tool:read", verb: "Read", noun: "file", plural: "files" },
};

function failureFixture() {
  const fixture = workFixture();
  const fail = (id: string, patch: Partial<ExternalCall> = {}) => {
    const call: ExternalCall = {
      tool: "external",
      name: "execute",
      summary: "Execute",
      callID: id,
      status: "error",
      error: "File not found",
      time: {},
      ...patch,
    };
    fixture.add({ kind: "tool", id, call }, {
      work: {},
      required: true,
      run: {
        label: "Execute",
        failureReason: call.error,
        toolError: { tool: call.name, ...toolFailureEvidence(call)! },
      },
    });
  };
  return {
    ...fixture,
    fail,
    project: () => workRuns({ ...fixture, terminal: false, now: 0 }),
  };
}

Deno.test("consecutive identical failures keep all 49 records in one Work run", () => {
  const { add, fail, project } = failureFixture();
  const ids = Array.from({ length: 49 }, (_, i) => `attempt-${i}`);
  for (const id of ids) {
    fail(id);
    add({ kind: "step", id: id + "-end", phase: "finish" });
  }
  const work = project();
  assertEquals(work.failed.map((run) => run.partIDs), [ids]);
  assertEquals(
    work.failed[0].repeatedFailure?.caption,
    "Execute failed: File not found x49",
  );
  assertEquals(work.virtualKeys, ["run:attempt-0", "bookkeeping"]);
  assertEquals(work.row("attempt-0")?.records.map((part) => part.id), ids);
  assertEquals(ids.map(work.runOf), ids.map(() => "attempt-0"));
  assertEquals(work.actions, 49);
  assertEquals(work.failedText, ", 49 failed");
});

Deno.test("recovered repeated failures fold into steps without losing any Work log record", () => {
  const { parts, add, fail, project } = failureFixture();
  for (const id of ["first", "second", "third"]) fail(id);
  add({
    id: "recovered",
    kind: "text",
    synthetic: false,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text: "Completed." }] }],
  }, { prose: true });
  const work = project();
  const segments = [{ messageID: "reply", parts }];
  assertEquals(
    selectExecutionStoppingFailures(work.failed, { segments }),
    [],
  );
  const path = projectReplyTurnPath({
    ownerID: "reply",
    runs: work.runs,
    segments,
  });
  assertEquals(
    path.before.map((stop) => [
      stop.kind,
      stop.executionState,
      stop.occurrenceCount,
    ]),
    [["error", "completed", 3]],
  );
  assertEquals(work.failed[0].partIDs, ["first", "second", "third"]);
  assertEquals(
    work.row("first")?.records.map((part) => part.id),
    ["first", "second", "third"],
  );
  assertEquals(work.failed[0].repeatedFailure?.occurrences.length, 3);
});

Deno.test("different tools, failure kinds, messages and intervening records break failure groups", () => {
  const { add, fail, project } = failureFixture();
  fail("a1");
  fail("a2");
  fail("b1", { name: "fetch" });
  fail("a3");
  fail("denied", { status: "denied" });
  fail("a4");
  fail("different-message", { error: "file not found" });
  fail("a5");
  // Visibility preferences must not make two nonconsecutive failures identical.
  add({ kind: "meta", id: "intervening-record" }, { hidden: true });
  fail("a6");
  fail("a7");
  assertEquals(project().failed.map((run) => run.partIDs), [
    ["a1", "a2"],
    ["b1"],
    ["a3"],
    ["denied"],
    ["a4"],
    ["different-message"],
    ["a5"],
    ["a6", "a7"],
  ]);
});

Deno.test("streaming growth keeps the first record key and leaves prior projections intact", () => {
  const { fail, project } = failureFixture();
  fail("first");
  const single = project();
  fail("second");
  const pair = project();
  fail("third");
  const triple = project();
  assertEquals(triple.failed.map((run) => run.partIDs), [[
    "first",
    "second",
    "third",
  ]]);
  assertEquals(pair.failed.map((run) => run.partIDs), [["first", "second"]]);
  assertEquals(single.failed.map((run) => run.partIDs), [["first"]]);
  for (const work of [single, pair, triple]) {
    assertEquals(work.failed[0].key, "first");
    assertEquals(work.virtualKeys, ["run:first"]);
  }
});

Deno.test("boundary parts are never work runs", () => {
  const interrupted: Part = {
    kind: "external",
    id: "interrupted",
    name: "interruption",
    activity: {
      category: "record",
      kindLabel: "Execution",
      title: "Interrupted",
      layout: "boundary",
      tone: "normal",
    },
  };
  const result = workRuns({
    parts: [interrupted],
    presentation: unknownPartPresentation,
    terminal: true,
    now: 0,
  });
  assertEquals(result.runs, []);
  assertEquals(result.segments, []);
  assertEquals(result.runOf(interrupted.id), undefined);
});

Deno.test("2.115 sample reply: five rows, seven actions, no step or completion rows", () => {
  const { parts, add, action, step, presentation } = workFixture();
  const update = (done: number) =>
    action(`tasks-${done}/3`, "Update tasks", 10, {
      merge: {
        key: "tool:todo",
        verb: "Update tasks",
        noun: "update",
        plural: "updates",
        keep: "latest",
      },
    });
  step(1, 4200, () => {
    update(0);
    action("read-css", "Read SidebarRow.css", 10, readFacts);
    action("read-spec", "Read sidebar-row-geometry.spec.ts", 10, readFacts);
    action("read-tree", "Read session-tree.ts", 10, readFacts);
  });
  step(2, 8400, () => {
    action(
      "task",
      "explore: Find where 1.19.3 session rows get their meta",
      62_000,
      { lane: "delegation", child: "explore" },
    );
    update(1);
  });
  step(3, 4300, () => {
    action("edit", "Edited SidebarRow.css", 10);
    update(2);
  });
  step(4, 3500, () => {
    action("bash", "Run the sidebar spec on 1.19.3", 38_000);
    update(3);
  });
  add({ kind: "text", id: "answer", synthetic: false, blocks: [] });
  add({
    kind: "external",
    id: "completion",
    name: "execution-end",
    activity: {
      category: "record",
      kindLabel: "Execution",
      title: "Execution succeeded",
      layout: "row",
      completion: { placement: "footer" },
      tone: "normal",
    },
  });

  const result = workRuns({ parts, presentation, terminal: true, now: 0 });
  assertEquals(result.runs.map((run) => run.label), [
    "Read 3 files",
    "explore: Find where 1.19.3 session rows get their meta",
    "Edited SidebarRow.css",
    "Run the sidebar spec on 1.19.3",
    "Update tasks",
  ]);
  assertEquals(result.actions, 7);
  assertEquals(result.failed, []);
  assertEquals(result.live, undefined);
  assertEquals(result.runs[0].partIDs, ["read-css", "read-spec", "read-tree"]);
  assertEquals(result.runs.at(-1)?.partIDs, ["tasks-3/3"]);
  assertEquals(result.runs.map((run) => run.thinkingMs), [
    4200,
    8400,
    4300,
    3500,
    undefined,
  ]);
  const thinking = result.segments.filter((segment) =>
    segment.lane === "thinking"
  );
  assertEquals(thinking.map((segment) => segment.weightMs), [
    4200,
    8400,
    4300,
    3500,
  ]);
  assertEquals(
    thinking.reduce((sum, segment) => sum + segment.weightMs, 0),
    20_400,
  );
  assertEquals(thinking.map((segment) => segment.run), [
    "read-css",
    "task",
    "edit",
    "bash",
  ]);
  assertEquals(result.runOf("read-tree"), "read-css");
  assertEquals(result.runOf("thought-1"), "read-css");
  assertEquals(result.runOf("answer"), undefined);
  assertEquals(result.bookkeeping.map((part) => part.id), [
    "step-1-start",
    "step-1-finish",
    "step-2-start",
    "step-2-finish",
    "step-3-start",
    "step-3-finish",
    "step-4-start",
    "step-4-finish",
    "completion",
  ]);
  for (const item of result.bookkeeping) {
    assertEquals(result.runOf(item.id), undefined);
  }
});

Deno.test("composer header sample: four actions and one failed run remain explicit", () => {
  const { parts, action, step, facts, presentation } = workFixture();
  step(1, 2100, () => action("v2", "Run the header spec on 2.2.6", 31_000));
  step(2, 1400, () => action("v1", "Run the header spec on 1.19.3", 44_000));
  facts.get("v1")!.required = true;
  step(3, 6000, () => {
    action("read-spec", "Read header-row.spec.ts", 10, readFacts);
    action("read-css", "Read Terminal.css", 10, readFacts);
  });
  const result = workRuns({ parts, presentation, terminal: true, now: 0 });
  assertEquals(result.actions, 4);
  assertEquals(result.failed.map((run) => run.key), ["v1"]);
  assertEquals(result.segments.find((segment) => segment.failed)?.run, "v1");
  assertEquals(
    result.summary,
    "Work log: 4 actions, 1 failed. Run the header spec on 2.2.6; Run the header spec on 1.19.3 (failed); Read 2 files",
  );
});

Deno.test("only the final task update remains, without interrupting a read run", () => {
  const { parts, action, presentation } = workFixture();
  const latest = {
    merge: {
      key: "updates",
      verb: "Update tasks",
      noun: "update",
      plural: "updates",
      keep: "latest" as const,
    },
  };
  action("a", "Read a", 100, readFacts);
  action("update-first", "Update tasks", 100, latest);
  action("b", "Read b", 100, readFacts);
  action("update-last", "Update tasks", 100, latest);
  const result = workRuns({ parts, presentation, terminal: true, now: 0 });
  assertEquals(result.runs.map((run) => [run.key, run.partIDs]), [
    ["a", ["a", "b"]],
    ["update-last", ["update-last"]],
  ]);
  assertEquals(result.actions, 3);
  assertEquals(result.runOf("update-first"), undefined);
  assertEquals(
    workRuns({ parts: parts.slice(0, 1), presentation, terminal: true, now: 0 })
      .runs[0].key,
    result.runs[0].key,
  );
});

Deno.test("run membership follows the part owner's visibility and retains untimed work", () => {
  const parts: Part[] = [
    { kind: "meta", id: "successful-tool" },
    { kind: "meta", id: "hidden" },
    { kind: "external", name: "op", id: "failed-tool" },
    {
      kind: "external",
      id: "delegate",
      name: "helper",
      activity: {
        kindLabel: "Delegate",
        category: "delegation",
        layout: "row",
        title: "Investigate",
        child: { sessionID: "child", label: "Explore" },
        tone: "normal",
      },
    },
  ];
  const present = (part: Part, toolDetails: boolean): PartPresentation => {
    if (part.id === "successful-tool") {
      return { work: toolDetails ? {} : undefined };
    }
    if (part.id === "failed-tool") return { work: {}, required: true };
    if (part.id === "hidden") return { work: {}, hidden: true };
    return unknownPartPresentation(part);
  };
  const input = { parts, terminal: true, now: 0 };
  assertEquals(
    workRuns({ ...input, presentation: (part) => present(part, true) }).actions,
    3,
  );
  const result = workRuns({
    ...input,
    presentation: (part) => present(part, false),
  });
  assertEquals(
    result.runs.map((run) => [run.key, run.lane, run.label, run.child]),
    [
      ["failed-tool", "action", "external", undefined],
      ["delegate", "delegation", "Investigate", "child"],
    ],
  );
  assertEquals(
    result.segments.map((segment) => [segment.run, segment.weightMs]),
    [["failed-tool", 0], ["delegate", 0]],
  );
});

Deno.test("strip compacts 80 alternating rows, preserving failed and active segments", () => {
  const { parts, action, facts, presentation } = workFixture();
  for (let index = 0; index < 80; index++) {
    action(`row-${index}`, `Action ${index}`, 1000);
    action(`thought-${index}`, "Thought", index + 1, { lane: "thinking" });
  }
  facts.get("row-40")!.required = true;
  const work = facts.get("row-79")!.work!;
  delete work.end;
  const input = { parts, presentation, terminal: false };
  const result = workRuns({ ...input, now: work.start! + 1200 });
  const later = workRuns({ ...input, now: work.start! + 2400 });
  assertEquals(result.runs.length, 80);
  assertEquals(result.segments.length, WORK_STRIP_MAX_SEGMENTS);
  assertEquals(
    result.segments.filter((segment) => segment.failed).map((
      segment,
    ) => [segment.run, segment.weightMs]),
    [["row-40", 1000]],
  );
  assertEquals(result.live?.key, "row-79");
  assertEquals(
    result.segments.filter((segment) => segment.live).map((
      segment,
    ) => [segment.run, segment.weightMs]),
    [["row-79", 1200]],
  );
  assertEquals(later.segments.find((segment) => segment.live)?.weightMs, 2400);
  assertEquals(
    workRuns({ ...input, terminal: true, now: 100_000 }).live,
    undefined,
  );
});

Deno.test("work model shares each reply revision and updates live weights without reprojection", () => {
  const part: Part = { kind: "meta", id: "bash" };
  const message: TranscriptReply["message"] = {
    id: "a",
    sessionID: "s",
    role: "assistant",
    agent: "build",
    time: { created: 0 },
    parts: [part],
    model: { provider: "fixture", model: "fixture" },
    tokens: {
      input: null,
      output: null,
      reasoning: null,
      cache: { read: null, write: null },
    },
    cost: null,
    interrupted: false,
  };
  const reply: TranscriptReply = {
    key: "reply:p",
    firstID: "a",
    lastID: "b",
    messageIDs: ["a", "b"],
    segments: [
      { messageID: "a", parts: [] },
      { messageID: "b", parts: [part] },
    ],
    message,
    revision: 1,
  };
  let now = 1000, preference = true, calls = 0, scans = 0;
  const model = createWorkModel({
    reply: (key) => key === reply.key ? reply : undefined,
    replyKeys: () => {
      scans++;
      return ["missing", reply.key];
    },
    replyRevision: () => reply.revision,
    presentation: () => {
      calls++;
      return { work: preference ? { start: 0 } : undefined };
    },
    presentationRevision: () => preference,
    clock: { now: () => now, retain: () => () => {} },
  });
  assertEquals(model.turns(), [reply.key]);
  const first = model.runs(reply.key)!;
  assertEquals(first.segments[0].weightMs, 1000);
  assertEquals(first.sourceOf("bash"), "b");
  assertEquals(first.rowTime("bash")?.extent, {
    x: 0,
    width: 100,
    thinking: undefined,
  });
  now = 2000;
  assertEquals(model.turns(), [reply.key]);
  assertEquals(scans, 1);
  assertStrictEquals(model.runs(reply.key), first);
  assertEquals(first.segments[0].weightMs, 2000);
  assertEquals(first.liveElapsed()?.text, "2s");
  assertEquals(calls, 1);
  reply.revision++;
  assertNotStrictEquals(model.runs(reply.key), first);
  assertEquals(calls, 2);
  preference = false;
  assertEquals(model.turns(), []);
  assertEquals(calls, 3);
});

Deno.test("reply Work log projects actions and failures, not step or success bookkeeping", () => {
  const marker: Part = {
    id: "native-marker",
    kind: "external",
    name: "step-finish",
    activity: {
      category: "stepMarkers",
      fold: true,
      kindLabel: "Step",
      layout: "row",
      title: "Step finished",
      tone: "normal",
    },
  };
  const success: Part = {
    ...marker,
    id: "success",
    activity: {
      ...marker.activity!,
      category: "record",
      completion: { placement: "footer" },
      title: "Execution succeeded",
    },
  };
  const failedStep: Part = {
    ...marker,
    id: "failed-step",
    activity: { ...marker.activity!, title: "Step failed", tone: "error" },
  };
  const failedExecution: Part = {
    ...success,
    id: "failed-execution",
    activity: {
      ...success.activity!,
      title: "Execution failed",
      tone: "error",
    },
  };
  const snapshot: Part = {
    ...marker,
    id: "snapshot",
    activity: { ...marker.activity!, category: "snapshots" },
  };
  const input: Part[] = [
    { id: "step-start", kind: "step", phase: "start" },
    marker,
    snapshot,
    { id: "step-end", kind: "step", phase: "finish" },
    failedStep,
    failedExecution,
    success,
  ];
  const work = workRuns({
    parts: input,
    terminal: true,
    now: 0,
    presentation: (part) => ({ ...unknownPartPresentation(part), work: {} }),
  });
  assertEquals(work.runs.flatMap((run) => run.partIDs), [
    "snapshot",
    "failed-step",
    "failed-execution",
  ]);
  assertEquals(work.bookkeeping.map((part) => part.id), [
    "step-start",
    "native-marker",
    "step-end",
    "success",
  ]);
});

Deno.test("path targets are lexical project-relative paths without corrupting prefixes or nonpaths", () => {
  for (
    const [path, directory, expected] of [
      ["/work/project/src/a.ts", "/work/project", "src/a.ts"],
      ["/work/project-old/a.ts", "/work/project/", "/work/project-old/a.ts"],
      [
        "/work/project/../outside/a.ts",
        "/work/project/.",
        "/work/project/../outside/a.ts",
      ],
      ["/work/project", "/work/project", "."],
      ["src/a.ts", "/work/project", "src/a.ts"],
      ["https://example.test/a", "/work/project", "https://example.test/a"],
      ["/work/project/a", undefined, "/work/project/a"],
    ]
  ) assertEquals(relativeTarget(path!, directory), expected);
});

Deno.test("copy text uses source blocks including rich inline, lists, code and tables", () => {
  assertEquals(
    blocksText([
      {
        b: "paragraph",
        inline: [
          { i: "text", text: "Hello " },
          { i: "strong", inline: [{ i: "text", text: "world" }] },
          { i: "break" },
          { i: "image", src: "file", alt: "diagram" },
        ],
      },
      {
        b: "list",
        ordered: false,
        items: [{
          blocks: [{
            b: "paragraph",
            inline: [{ i: "code", text: "source.ts" }],
          }],
        }],
      },
      { b: "code", text: "const x = 1;" },
      {
        b: "table",
        align: [null],
        header: [[{ i: "text", text: "Name" }]],
        rows: [[[{ i: "text", text: "OTK" }]]],
      },
    ]),
    "Hello world\ndiagram\n\nsource.ts\n\nconst x = 1;\n\nName\nOTK",
  );
});

Deno.test("workSegmentKey stays unique and stable across rebuilds even when thoughts share a target run", () => {
  const build = (now: number) =>
    workRuns({
      parts: [
        { kind: "meta", id: "thought-1" },
        { kind: "meta", id: "thought-2" },
        { kind: "meta", id: "action-1" },
      ],
      terminal: false,
      now,
      presentation: (part) =>
        part.id === "action-1"
          ? { work: { start: 3000 }, run: { label: "Edit" } }
          : {
            work: { start: 1000, end: 2000 },
            run: { lane: "thinking", label: "Thought" },
          },
    });
  const first = build(4000);
  const second = build(5000);
  assertEquals(first.segments.map((s) => s.run), [
    "action-1",
    "action-1",
    "action-1",
  ]);
  assertEquals(first.segments.map(workSegmentKey), [
    "thought-1",
    "thought-2",
    "action-1",
  ]);
  assertEquals(
    second.segments.map(workSegmentKey),
    first.segments.map(workSegmentKey),
  );
});

Deno.test("projectSliceWorkInput filters parts and retryEvidence to slice segments", () => {
  const partA: Part = {
    id: "p-read",
    kind: "tool",
    call: {
      tool: "read",
      callID: "c-read",
      status: "completed",
      path: "a.ts",
      loaded: [],
      time: { start: 10, end: 20 },
    },
  };
  const partB: Part = {
    id: "p-read-b",
    kind: "tool",
    call: {
      tool: "read",
      callID: "c-read-b",
      status: "completed",
      path: "b.ts",
      loaded: [],
      time: { start: 30, end: 40 },
    },
  };
  const evA: RetryEvidence = {
    messageID: "m1",
    number: 1,
    cause: "retry a",
    scheduled: true,
    part: { id: "r1", kind: "external", name: "retry" },
  };
  const evB: RetryEvidence = {
    messageID: "m2",
    number: 2,
    cause: "retry b",
    scheduled: true,
    part: { id: "r2", kind: "external", name: "retry" },
  };
  const reply: Pick<
    TranscriptReply,
    "message" | "retryEvidence" | "runStatus"
  > = {
    message: {
      id: "m1",
      sessionID: "s",
      role: "assistant",
      agent: "build",
      model: { provider: "p", model: "m" },
      time: { created: 1, completed: 50 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [partA, partB],
    },
    retryEvidence: [evA, evB],
    runStatus: { turnID: "t", at: 50, state: "done" },
  };
  const input = projectSliceWorkInput(reply, [{
    messageID: "m1",
    parts: [partA],
  }]);
  assertEquals(input.parts, [partA]);
  assertEquals(input.terminal, true);
  assertEquals(input.retryEvidence, [evA]);
  assertEquals(input.runStatus, reply.runStatus);
});

Deno.test("createWorkModel.sliceRuns projects per-slice question work without promoted question calls and caches by revision", () => {
  const preTool: Part = {
    id: "p-pre",
    kind: "tool",
    call: {
      tool: "read",
      callID: "c-pre",
      status: "completed",
      path: "spec.md",
      loaded: [],
      time: { start: 100, end: 200 },
    },
  };
  const questionPart: Part = {
    id: "p-q",
    kind: "tool",
    call: {
      tool: "question",
      callID: "c-q",
      status: "completed",
      time: { start: 210, end: 250 },
      questions: [{ text: "Proceed?", options: [], answer: ["Yes"] }],
    },
  };
  const postText: Part = {
    id: "p-text",
    kind: "text",
    synthetic: false,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text: "Done." }] }],
  };
  const m1 = {
    id: "m1",
    sessionID: "s",
    role: "assistant" as const,
    replyTo: "u1",
    agent: "build",
    model: { provider: "p", model: "m" },
    time: { created: 100, completed: 250 },
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    interrupted: false,
    parts: [preTool, questionPart],
  };
  const m2 = {
    ...m1,
    id: "m2",
    time: { created: 260, completed: 300 },
    parts: [postText],
  };
  let revision = 1;
  let presentationVersion = 1;
  const reply: TranscriptReply = {
    key: "reply:u1",
    firstID: "m1",
    lastID: "m2",
    messageIDs: ["m1", "m2"],
    segments: [
      { messageID: "m1", parts: m1.parts, time: m1.time },
      { messageID: "m2", parts: m2.parts, time: m2.time },
    ],
    message: { ...m1, parts: [...m1.parts, ...m2.parts] },
    revision,
  };
  const turns = projectQuestionTranscript(
    reply,
    [
      { turnID: "u1", firstID: "m1", lastID: "m1", calls: ["c-q"] },
      { turnID: "u1", firstID: "m2", lastID: "m2", calls: [] },
    ],
    { m1, m2 },
  );
  assertEquals(turns.length, 2);

  const model = createWorkModel({
    reply: (key) => key === reply.key ? { ...reply, revision } : undefined,
    replyKeys: () => [reply.key],
    presentationRevision: () => presentationVersion,
    clock: { now: () => 500, retain: () => () => {} },
    presentation: (part): PartPresentation =>
      part.kind === "tool"
        ? {
          work: { start: part.call.time.start, end: part.call.time.end },
          run: { label: `Call ${part.call.tool}` },
        }
        : unknownPartPresentation(part),
  });

  // Full turn-wide runs retain all tool calls (including pre-question and question).
  assertEquals(
    model.runs(reply.key)?.runs.flatMap((run) => run.partIDs),
    ["p-pre", "p-q"],
  );

  // Slice 0 keeps pre-question work and excludes the promoted question call.
  const slice0 = model.sliceRuns(reply.key, turns[0].segments)!;
  assertEquals(slice0.runs.flatMap((run) => run.partIDs), ["p-pre"]);

  // Slice 1 has zero stray runs (no slice 0 work, no promoted question call).
  const slice1 = model.sliceRuns(reply.key, turns[1].segments)!;
  assertEquals(slice1.runs, []);

  // Cache returns identical instance while revision and presentationRevision hold.
  assertStrictEquals(model.sliceRuns(reply.key, turns[0].segments), slice0);

  // Bumping presentationRevision or reply revision invalidates the slice cache.
  presentationVersion++;
  const afterPresentation = model.sliceRuns(reply.key, turns[0].segments)!;
  assertNotStrictEquals(afterPresentation, slice0);
  revision++;
  const afterRevision = model.sliceRuns(reply.key, turns[0].segments)!;
  assertNotStrictEquals(afterRevision, afterPresentation);
});

/** Evaluate the real registry presenter without loading the DOM/CSS renderer graph. */
async function toolPartRegistry(): Promise<PartRegistry> {
  const source = await Deno.readTextFile(
    new URL("../components/parts/ToolPart.tsx", import.meta.url),
  );
  const file = ts.createSourceFile(
    "ToolPart.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const declarations = file.statements.filter((node) =>
    ts.isFunctionDeclaration(node) && node.name?.text === "registerToolPart" ||
    ts.isVariableStatement(node) &&
      node.declarationList.declarations.some((item) =>
        ts.isIdentifier(item.name) && item.name.text === "admitsTool"
      )
  ).map((node) => node.getText(file).replace("export ", "")).join("\n");
  const { outputText } = ts.transpileModule(declarations, {
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      jsx: ts.JsxEmit.React,
    },
  });
  const register = new Function(
    "isToolCallLive",
    "toolFailureEvidence",
    `${outputText}\nreturn registerToolPart;`,
  )(isToolCallLive, toolFailureEvidence) as (
    parts: PartRegistry,
    tools: ToolRegistry,
  ) => void;
  const parts = new PartRegistry();
  register(parts, new ToolRegistry());
  return parts;
}

Deno.test("2.481b: full and slice caches invalidate on activity changes without a reply revision", async () => {
  const part: Part = {
    id: "tool",
    kind: "tool",
    call: {
      tool: "read",
      callID: "call",
      status: "running",
      path: "plan.md",
      loaded: [],
      time: { start: 0 },
    },
  };
  const projection = createTranscriptProjection();
  projection.reset([{
    id: "a",
    sessionID: "s",
    role: "assistant",
    time: { created: 0, completed: 1 },
    agent: "build",
    cost: null,
    interrupted: false,
    parts: [part],
    tokens: {
      input: null,
      output: null,
      reasoning: null,
      cache: { read: null, write: null },
    },
  }]);
  const reply = projection.state.repliesByID["reply:a"];
  const parts = await toolPartRegistry();
  let live = true;
  const model = createWorkModel({
    reply: () => reply,
    replyKeys: () => [reply.key],
    turnLive: () => live,
    clock: { now: () => 10, retain: () => () => {} },
    presentation: (part) =>
      parts.presentation(part, { ...DEFAULT_PREFS, toolDetails: true }),
  });
  const running = model.runs(reply.key)!;
  const tail = model.sliceRuns(reply.key, reply.segments, true)!;
  assertEquals(
    running.live?.key,
    part.id,
    "a completed model call does not settle its live turn",
  );
  assertEquals(tail.live?.key, part.id);
  assertStrictEquals(model.runs(reply.key), running);
  assertStrictEquals(model.sliceRuns(reply.key, reply.segments, true), tail);
  const historical = model.sliceRuns(reply.key, reply.segments, false)!;
  assertEquals(historical.live, undefined);
  assertNotStrictEquals(historical, tail);
  live = false;
  const settled = model.runs(reply.key)!;
  const settledSlice = model.sliceRuns(reply.key, reply.segments, true)!;
  assertNotStrictEquals(settled, running);
  assertEquals(settled.live, undefined);
  assertEquals(settledSlice.live, undefined);
  live = true;
  assertEquals(model.runs(reply.key)?.live?.key, part.id);
  assertEquals(
    model.sliceRuns(reply.key, reply.segments, true)?.live?.key,
    part.id,
  );
});

Deno.test("2.481b: cached shell WorkModel tracks settlement and resume after its reactive owner reruns", async () => {
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-read",
      "--allow-env",
      "--conditions=browser",
      new URL("./fixtures/shell-work-model.ts", import.meta.url).pathname,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(
    result.code,
    0,
    new TextDecoder().decode(result.stderr) +
      new TextDecoder().decode(result.stdout),
  );
});

Deno.test("2.481b: tool presenters declare terminal eligibility and WorkRuns consumes it without part dispatch", async () => {
  const parts = await toolPartRegistry();
  for (
    const status of [
      "running",
      "pending",
      "completed",
      "error",
      "denied",
    ] as const
  ) {
    const part: Part = {
      id: "tool",
      kind: "tool",
      call: {
        tool: "read",
        callID: "c",
        status,
        time: { start: 0 },
        path: "x",
        loaded: [],
      },
    };
    const present = (part: Part) =>
      parts.presentation(part, { ...DEFAULT_PREFS, toolDetails: true });
    const eligible = status === "running" || status === "pending";
    assertEquals(present(part).work?.liveEligible, eligible);
    assertEquals(
      !!workRuns({
        parts: [part],
        terminal: true,
        turnLive: true,
        now: 10,
        presentation: present,
      }).live,
      eligible,
    );
    assertEquals(
      workRuns({
        parts: [part],
        terminal: false,
        turnLive: false,
        now: 10,
        presentation: present,
      }).live,
      undefined,
    );
  }
});
