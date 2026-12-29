// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals, assertObjectMatch } from "@std/assert";
import type { Activity, ContextMessage, Message } from "@otk/protocol";
import { activitySpans, createTranscriptProjection } from "../mod.ts";
import {
  completionMatchesReply,
  createRecordProjection,
  isOutgoingContextReply,
  isReplyCompletionRecord,
} from "../activity-spans.ts";

function record(id: string, activity: Partial<Activity> = {}): ContextMessage {
  return {
    id,
    sessionID: "session",
    role: "context",
    time: { created: Number(id.replace(/\D/g, "")) * 1000 },
    parts: [{
      kind: "external",
      id: `part-${id}`,
      name: "invented/record",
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
        ...activity,
      },
    }],
  };
}
function answer(
  id: string,
  replyTo?: string,
): Extract<Message, { role: "assistant" }> {
  return {
    id,
    sessionID: "session",
    role: "assistant",
    replyTo,
    time: { created: Number(id.replace(/\D/g, "")) * 1000, completed: 5000 },
    agent: "build",
    model: { provider: "test", model: "test" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    interrupted: false,
    parts: [],
  };
}

function group(messages: Message[]) {
  const projection = createTranscriptProjection();
  projection.reset(messages);
  return activitySpans(
    projection.state.replyIDs,
    projection.state.repliesByID,
  );
}

Deno.test("activity breaks partition lookahead, silent completions, and identical records", () => {
  const p = createTranscriptProjection();
  p.reset([
    {
      id: "answer",
      sessionID: "session",
      role: "assistant",
      time: { created: 0, completed: 500 },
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
    { ...record("r1"), parts: [] },
    record("r2"),
    record("r3"),
  ]);
  const records = createRecordProjection();
  const value = records.reconcile(
    p.state.replyIDs,
    p.state.repliesByID,
    new Set(["r1", "r2"]),
  );
  assertEquals(value.keys, [
    "reply:answer",
    "r1",
    "activity:r2",
    "activity:r3",
  ]);
  assertEquals(value.groups["activity:r2"].members, ["r2"]);
  assertEquals(value.groups["activity:r3"].members, ["r3"]);
  assertEquals(value.groups["activity:r2"].children?.[0].members, ["r2"]);

  const completion = record("r2", {
    completion: { placement: "footer" },
  });
  p.reset([p.state.messagesByID.answer, completion, record("r3")]);
  const detached = records.reconcile(
    p.state.replyIDs,
    p.state.repliesByID,
    new Set(["reply:answer", "r2"]),
  );
  assertEquals(detached.groups[detached.owners.r2].silent, true);
  assertEquals(detached.groups[detached.owners.r2].completionOf, undefined);
  assertEquals(detached.completions["reply:answer"], undefined);
});

Deno.test("prepending and splitting an activity interval never reuse its live key", () => {
  const projection = createTranscriptProjection();
  const left = record("r1"), right = record("r3");
  projection.reset([right]);
  const [key] = projection.state.records.keys;
  projection.reset([left, right]);
  assertEquals(projection.state.records.keys, [key]);
  projection.reset([
    left,
    { ...record("r2"), role: "user", parts: [] },
    right,
  ]);
  const value = projection.state.records;
  assertEquals(value.keys.length, 3);
  assertEquals(new Set(value.keys).size, 3);
  assertEquals(value.groups[value.owners.r1].members, ["r1"]);
  assertEquals(value.groups[value.owners.r3].members, ["r3"]);
});

Deno.test("activity spans summarize mixed records and preserve every reveal path", () => {
  const value = group([
    record("r1"),
    record("r2"),
    record("r3", {
      kindLabel: "Execution",
      title: "Execution succeeded",
      summary: { kind: "execution", noun: "run", plural: "runs" },
    }),
    record("r4", {
      kindLabel: "System",
      title: "System",
      summary: {
        kind: "system",
        noun: "system update",
        plural: "system updates",
      },
    }),
    record("r5", {
      kindLabel: "Subagent result",
      title: "Junior finished",
      summary: {
        kind: "subagent",
        noun: "helper finished",
        plural: "helpers finished",
      },
    }),
    record("r6", {
      kindLabel: "Shell result",
      title: "Shell finished",
      summary: { kind: "shell", noun: "shell", plural: "shells" },
    }),
  ]);
  assertEquals(value.keys, ["activity:r1"]);
  const span = value.groups["activity:r1"];
  assertEquals(span.members, ["r1", "r2", "r3", "r4", "r5", "r6"]);
  assertEquals(
    span.title,
    "2 permissions, 1 run, 1 system update, 1 helper finished, 1 shell",
  );
  assertEquals(span.time, undefined);
  assertEquals(span.children?.[0].members, ["r1", "r2"]);
  assertEquals(span.children?.[0].count, 2);
  assertEquals(value.parents.r2, ["activity:r1", "records:r1"]);
  assertEquals(value.parents.r6, ["activity:r1"]);
  assertEquals(value.owners.r6, "activity:r1");
});

Deno.test("empty and mixed context records retain shape and count failures across all parts", () => {
  const empty = { ...record("r1"), parts: [] };
  const failure = record("r2", { tone: "error" });
  const mixed = {
    ...failure,
    parts: [
      { kind: "text" as const, id: "text", synthetic: true, blocks: [] },
      ...failure.parts,
    ],
  };
  const value = group([empty, mixed]);
  assertEquals(value.groups["activity:r1"].members, ["r1", "r2"]);
  assertEquals(value.groups["activity:r1"].breakouts, ["r1", "r2"]);
  assertEquals(value.groups["activity:r1"].failureTitle, "1 failed");
});

Deno.test("unsafe records break out inside one interval; conversation separates intervals", () => {
  for (
    const activity of [
      { tone: "error" as const },
      {
        state: {
          key: "opaque",
          label: "Working",
          facts: { active: true, terminal: false },
        },
      },
      {
        state: {
          key: "opaque",
          label: "Needs you",
          facts: { active: false, terminal: false },
        },
      },
    ]
  ) {
    const value = group([
      record("r1"),
      record("r2"),
      record("r3", activity),
      record("r4"),
      record("r5"),
    ]);
    assertEquals(value.keys, ["activity:r1"]);
    assertEquals(value.groups.r3, undefined);
    assertEquals(value.owners.r3, "activity:r1");
    assertEquals(value.groups["activity:r1"].breakouts, ["r3"]);
  }
  const prompt: Message = {
    id: "r3",
    sessionID: "session",
    role: "user",
    time: { created: 3000 },
    parts: [{ kind: "text", id: "text", blocks: [], synthetic: false }],
  };
  assertEquals(
    group([record("r1"), record("r2"), prompt, record("r4"), record("r5")])
      .keys,
    ["activity:r1", "r3", "activity:r4"],
  );
});

Deno.test("boundary between interval members splits the interval", () => {
  const helper = {
    kind: "helper",
    noun: "helper finished",
    plural: "helpers finished",
  };
  const value = group([
    answer("a1"),
    record("r2", { summary: helper }),
    record("r3", {
      summary: { kind: "shell", noun: "shell", plural: "shells" },
    }),
    record("r4", { layout: "boundary", category: "compaction" }),
    record("r5", { summary: helper }),
  ]);
  assertEquals(value.keys, ["reply:a1", "activity:r2", "r4", "activity:r5"]);
  assertEquals(value.owners.r4, "r4");
  assertEquals(
    Object.values(value.groups).map((group) => ({
      members: group.members,
      breakouts: group.breakouts,
      children: group.children?.flatMap((child) => child.members),
    })),
    [
      { members: ["r2", "r3"], breakouts: [], children: ["r2", "r3"] },
      { members: ["r5"], breakouts: [], children: ["r5"] },
    ],
  );
});

Deno.test("boundary alone after a reply", () => {
  const value = group([answer("a1"), record("r2", { layout: "boundary" })]);
  assertEquals(value.keys, ["reply:a1", "r2"]);
  assertEquals(Object.keys(value.groups), []);
  assertEquals(value.completions["reply:a1"], undefined);
});

Deno.test("records after a boundary are not the completion of the reply before it", () => {
  const value = group([
    answer("a1"),
    record("r2", { layout: "boundary" }),
    record("r3", { completion: { placement: "footer" } }),
  ]);
  assertEquals(value.completions["reply:a1"], undefined);
  assertEquals(value.keys, ["reply:a1", "r2", "activity:r3"]);
});

Deno.test("mid-turn compaction partitions assistant runs in chronological order", () => {
  const projection = createTranscriptProjection();
  projection.reset([
    { ...record("p1"), role: "user", parts: [] },
    answer("a2", "p1"),
    record("r3", { layout: "boundary", category: "compaction" }),
    answer("a4", "p1"),
  ]);
  assertEquals(projection.state.records.keys, [
    "p1",
    "reply:p1",
    "r3",
    "reply:p1:1",
  ]);
  assertEquals(projection.state.repliesByID["reply:p1"].messageIDs, ["a2"]);
  assertEquals(projection.state.repliesByID["reply:p1:1"].messageIDs, ["a4"]);
});

Deno.test("V1 marker and summary share the first boundary entry and revise it as the summary changes", () => {
  const compaction = {
    layout: "boundary" as const,
    category: "compaction" as const,
    boundary: { key: "r1" },
  };
  const marker = record("r1", { ...compaction, title: "Marker" });
  const prompt: Message = { ...record("p2"), role: "user", parts: [] };
  const projection = createTranscriptProjection();
  projection.reset([marker, prompt]);
  const before = projection.state.records.revisions.r1;
  projection.merge([record("r3", { ...compaction, title: "Running summary" })]);
  const running = projection.state.records;
  assertEquals(running.keys, ["r1", "p2"]);
  assertObjectMatch(running, { boundaries: { r1: ["r1", "r3"] } });
  assertEquals(running.owners.r3, "r1");
  assertEquals(Object.keys(running.groups), []);
  assertNotEquals(running.revisions.r1, before);
  projection.apply({
    op: "part.upsert",
    messageID: "r3",
    part: record("r3", { ...compaction, title: "Finished summary" }).parts[0],
  });
  assertNotEquals(projection.state.records.revisions.r1, running.revisions.r1);
  assertEquals(projection.state.records.keys, running.keys);
});

Deno.test("V2 compactions with the same title and distinct part IDs are separate boundaries", () => {
  const compaction = { layout: "boundary", category: "compaction" } as const;
  const value = group([record("r1", compaction), record("r2", compaction)]);
  assertEquals(value.keys, ["r1", "r2"]);
  assertObjectMatch(value, { boundaries: { r1: ["r1"], r2: ["r2"] } });
  assertEquals(Object.keys(value.groups), []);
});

Deno.test("singletons mint intervals and identical groups do not cross kinds or details", () => {
  assertEquals(group([record("r1")]).keys, ["activity:r1"]);
  const value = group([
    record("r1"),
    record("r2", { detail: "different" }),
    record("r3", { kindLabel: "Other" }),
  ]);
  assertEquals(
    value.groups["activity:r1"].children?.map((row) => row.members),
    [["r1"], ["r2"], ["r3"]],
  );
});

Deno.test("outgoing user-sent context rows stay separate from incoming intervals and assistant completions", () => {
  const incomingCompletion = record("r1", {
    kindLabel: "Execution",
    title: "Execution succeeded",
    summary: { kind: "execution", noun: "run", plural: "runs" },
    completion: { placement: "footer" },
  });
  const userShell = record("r2", {
    kindLabel: "User shell",
    title: "You ran shell: Exited with code 2",
    detail: "! 1) Make programs names smaller",
    summary: { kind: "shell", noun: "shell command", plural: "shell commands" },
    direction: "outgoing",
    category: "outgoing",
    tone: "error",
  });
  const userShellSent = record("r3", {
    kindLabel: "Shell sent to model",
    title: "Sent to model (shell): Exited with code 2",
    detail: "! 1) Make programs names smaller",
    summary: { kind: "shell", noun: "shell result", plural: "shell results" },
    direction: "outgoing",
    category: "outgoing",
    tone: "error",
  });
  const incomingPerm = record("r4", { title: "Permission once" });

  const projection = createTranscriptProjection();
  projection.reset([
    answer("a0"),
    incomingCompletion,
    userShell,
    userShellSent,
    incomingPerm,
  ]);
  assertEquals(
    isOutgoingContextReply(projection.state.repliesByID["r1"]),
    false,
  );
  assertEquals(
    isOutgoingContextReply(projection.state.repliesByID["r2"]),
    true,
  );
  assertEquals(
    isOutgoingContextReply(projection.state.repliesByID["reply:a0"]),
    false,
  );

  const value = projection.state.records;
  assertEquals(value.keys, [
    "reply:a0",
    "activity:r1",
    "activity:r2",
    "activity:r4",
  ]);
  // The preceding assistant completion stays silent and attached to reply:a0.
  assertEquals(value.groups["activity:r1"].members, ["r1"]);
  assertEquals(value.groups["activity:r1"].silent, true);
  assertEquals(value.groups["activity:r1"].direction, undefined);
  assertEquals(value.completions["reply:a0"], "activity:r1");
  // Outgoing user-sent records form their own outgoing interval, never mixed with incoming.
  assertEquals(value.groups["activity:r2"].members, ["r2", "r3"]);
  assertEquals(value.groups["activity:r2"].direction, "outgoing");
  assertEquals(value.groups["activity:r2"].category, "outgoing");
  assertEquals(value.groups["activity:r2"].completionOf, undefined);
  // Following incoming record starts a fresh incoming interval.
  assertEquals(value.groups["activity:r4"].members, ["r4"]);
  assertEquals(value.groups["activity:r4"].direction, undefined);

  // Direct outgoing record right after an assistant reply never becomes its footer completion.
  const directAfterReply = group([answer("a1"), userShell]);
  assertEquals(directAfterReply.completions["reply:a1"], undefined);
  assertEquals(directAfterReply.groups["activity:r2"].direction, "outgoing");
  assertEquals(directAfterReply.groups["activity:r2"].completionOf, undefined);
});

Deno.test("2.414: assistant -> Execution succeeded -> General finished -> assistant partitions footer ownership", () => {
  for (const title of ["General finished", "System"]) {
    const value = group([
      answer("a1", "prompt"),
      {
        ...record("r2", {
          title: "Execution succeeded",
          completion: { placement: "footer" },
        }),
        runStatus: { turnID: "prompt", state: "done", at: 2000 },
      },
      record("r3", { title }),
      answer("a4", "next"),
    ]);
    assertEquals(value.keys, [
      "reply:prompt",
      "activity:r2",
      "activity:r3",
      "reply:next",
    ]);
    assertEquals(value.groups["activity:r2"].members, ["r2"]);
    assertEquals(value.groups["activity:r2"].silent, true);
    assertEquals(value.groups["activity:r2"].completionOf, "reply:prompt");
    assertEquals(value.completions, { "reply:prompt": "activity:r2" });
    assertEquals(value.groups["activity:r3"].members, ["r3"]);
    assertEquals(value.groups["activity:r3"].silent, false);
    assertEquals(value.groups["activity:r3"].completionOf, undefined);
  }
});

Deno.test("2.414: later completions never attach a non-completion interval to a reply", () => {
  const value = group([
    answer("a1"),
    record("r2", { title: "System" }),
    record("r3", { completion: { placement: "footer" } }),
  ]);
  assertEquals(value.groups["activity:r2"].members, ["r2", "r3"]);
  assertEquals(value.groups["activity:r2"].silent, false);
  assertEquals(value.groups["activity:r2"].completionOf, undefined);
  assertEquals(Object.keys(value.completions), []);
});

Deno.test("2.414: foreign turn and session completions do not claim the preceding reply", () => {
  for (
    const foreign of [
      { runStatus: { turnID: "other", state: "done" as const, at: 2000 } },
      { sessionID: "other-session" },
    ]
  ) {
    const value = group([
      answer("a1", "prompt"),
      { ...record("r2", { completion: { placement: "footer" } }), ...foreign },
    ]);
    assertEquals(Object.keys(value.completions), []);
    assertEquals(value.groups["activity:r2"].completionOf, undefined);
  }
});

Deno.test("2.414: completion helpers require settled incoming footer and matching assistant identity", () => {
  const p = createTranscriptProjection();
  const completion = record("r2", { completion: { placement: "footer" } });
  p.reset([
    answer("a1", "prompt"),
    completion,
    record("r3", {
      completion: { placement: "footer" },
      direction: "outgoing",
    }),
    record("r4", { completion: { placement: "footer" }, tone: "error" }),
    record("r5", { title: "System" }),
    record("r6", {
      completion: { placement: "footer" },
      state: {
        key: "working",
        label: "Working",
        facts: { active: true, terminal: false },
      },
    }),
    {
      ...completion,
      id: "r7",
      parts: [...completion.parts, {
        id: "extra",
        kind: "unknown",
        label: "Unknown",
      }],
    },
  ]);
  const replies = p.state.repliesByID;
  assertEquals(isReplyCompletionRecord(replies.r2), true);
  for (const id of ["r3", "r4", "r5", "r6", "r7", "reply:prompt"]) {
    assertEquals(isReplyCompletionRecord(replies[id]), false);
  }
  assertEquals(
    isReplyCompletionRecord({ ...replies.r2, pending: true }),
    false,
  );
  assertEquals(
    completionMatchesReply(replies.r2, replies["reply:prompt"]),
    true,
  );
  assertEquals(completionMatchesReply(replies.r2, replies.r5), false);
  p.reset([answer("a1"), {
    ...completion,
    runStatus: { turnID: "a1", state: "done", at: 2000 },
  }]);
  assertEquals(
    completionMatchesReply(
      p.state.repliesByID.r2,
      p.state.repliesByID["reply:a1"],
    ),
    true,
  );
});
