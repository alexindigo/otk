// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import {
  createTranscriptInteraction,
  projectIntervalStops,
  projectTranscript,
  type TurnPathCollapseState,
} from "@otk/client";
import { type Activity, DEFAULT_PREFS, type Message } from "@otk/protocol";
import { PartRegistry } from "../registries/renderers.ts";
import {
  bridgeGapRun,
  collapseAdjacentGaps,
  projectRenderableTranscriptRows,
  transcriptRowMeasurementKey,
} from "../components/transcript-rows.ts";

function record(
  id: string,
  time: number,
  activity: Partial<Activity>,
): Message {
  return {
    id,
    sessionID: "opcv2-ses_rows",
    role: "context",
    time: { created: time },
    parts: [{
      id: `${id}-part`,
      kind: "external",
      name: activity.category === "compaction"
        ? "opencode-v2/compaction"
        : "opencode-v2/idle",
      content: activity.category === "compaction" || undefined,
      activity: {
        kindLabel: "Activity",
        summary: {
          kind: "completion",
          noun: "completion",
          plural: "completions",
        },
        title: "Completed",
        category: "record",
        layout: "row",
        tone: "normal",
        ...activity,
      },
    }],
  };
}

const idle = record("idle", 3, { completion: { placement: "footer" } });
const empty: Message = {
  id: "empty",
  sessionID: idle.sessionID,
  role: "user",
  time: { created: 1 },
  parts: [],
};
const footer: Message = {
  id: "answer",
  sessionID: idle.sessionID,
  role: "assistant",
  time: { created: 2, completed: 3 },
  agent: "build",
  model: { provider: "test", model: "test" },
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  cost: 0,
  interrupted: false,
  parts: [],
};

function fixture(messages: Message[]) {
  const source = projectTranscript(messages);
  const interaction = createTranscriptInteraction();
  const parts = new PartRegistry();
  parts.register("hidden", () => null, (_part, prefs) => ({
    hidden: !prefs.expandRecords,
    get text(): string {
      throw new Error("Row admission does not read copy source");
    },
  }));
  const rows = (
    expandRecords = false,
    input: Partial<Parameters<typeof projectRenderableTranscriptRows>[0]> = {},
    previous?: ReturnType<typeof projectRenderableTranscriptRows>,
  ) => {
    const prefs = { ...DEFAULT_PREFS, expandRecords };
    return projectRenderableTranscriptRows({
      records: source.records,
      replies: source.repliesByID,
      read: (id) => source.messagesByID[id],
      interaction,
      prefs,
      present: (part) => parts.presentation(part, prefs),
      ...input,
    }, previous);
  };
  return { source, interaction, rows };
}

Deno.test("renderable transcript rows reuse publication and isolate paging", () => {
  const { rows, source } = fixture([footer, idle]);
  const before = rows();
  assertEquals(before.completions.size, 1);
  assertStrictEquals(rows(false, {}, before), before);
  const paging = rows(false, { olderBoundary: source.messageIDs[0] }, before);
  assertEquals(paging.showOlder, true);
  assertStrictEquals(paging.keys, before.keys);
  assertStrictEquals(paging.completions, before.completions);
});

Deno.test("live older control requires a real boundary and a failed page", () => {
  const { rows, source } = fixture([empty]);
  const olderBoundary = source.messageIDs[0];
  const retryOlderPage = () => Promise.resolve();
  const exhausted = { olderCursor: null, gaps: [] };
  const open = { ...exhausted, olderCursor: "cursor:before" };
  assertEquals(
    rows(false, { olderBoundary, olderPage: exhausted }).showOlder,
    false,
  );
  assertEquals(
    rows(false, { olderBoundary, olderPage: open }).showOlder,
    false,
  );
  assertEquals(
    rows(false, {
      olderBoundary,
      olderPage: { ...exhausted, retryOlderPage },
    }).showOlder,
    false,
  );
  assertEquals(
    rows(false, { olderPage: { ...open, retryOlderPage } }).showOlder,
    true,
  );
  assertEquals(
    rows(false, {
      olderPage: {
        ...exhausted,
        gaps: [{ older: "cursor:gap" }],
        retryOlderPage,
      },
    }).showOlder,
    true,
  );
  assertEquals(
    rows(false, {
      olderPage: { ...open, retryOlderPage },
      paging: true,
    }).showOlder,
    false,
  );
});

Deno.test("D113: standalone silent completion follows the existing disclosure and keeps the raw paging boundary", async () => {
  const { rows, source, interaction } = fixture([idle]);
  const key = "activity:idle";
  assertEquals(source.records.keys, [key]);
  assertEquals(source.records.groups[key].silent, true);
  const olderBoundary = source.messageIDs[0];
  const closed = rows(false, { olderBoundary });
  assertEquals(closed.keys, []);
  assertEquals(closed.showOlder, true);
  assertEquals(rows().showOlder, false);
  assertEquals(
    rows(false, { olderBoundary, exhausted: true }).showOlder,
    false,
  );
  assertEquals(rows(true).keys, [key]);
  assertEquals(source.messageIDs, [idle.id]);
  interaction.reveal([key]);
  assertEquals(rows().keys, [key]);
  await interaction.disclosures.bind("silent", interaction.identify(key)).set(
    false,
  );
  // Closing a previously opened interval keeps its header, not its body.
  assertEquals(rows().keys, [key]);
});

Deno.test("D113: actionable adjacencies and progress or recovery admit otherwise empty rows", () => {
  const { rows, source } = fixture([empty]);
  const gap = "gap:old", revert = "revert:prompt";
  const records = { ...source.records, keys: [gap, empty.id, revert] };
  const input = { records, gapKeys: new Set([gap]), revertKey: revert };
  assertEquals(rows(false, input).keys, [gap, revert]);
  assertEquals(
    rows(false, { ...input, progressID: empty.id }).keys,
    records.keys,
  );
  assertEquals(
    rows(false, { ...input, recovery: () => "unavailable" }).keys,
    records.keys,
  );
});

Deno.test("D113: empty replies are excluded, but a metadata-only assistant owns its folded completion", () => {
  const hidden: Message = {
    ...empty,
    id: "hidden",
    parts: [{ kind: "external", id: "hidden-part", name: "hidden" }],
  };
  const { rows } = fixture([empty, hidden, footer, idle]);
  const closed = rows();
  assertEquals(closed.keys, ["reply:answer"]);
  assertEquals(closed.completions.get("reply:answer")?.members, [idle.id]);
  assertEquals(rows(true).keys, ["hidden", "reply:answer"]);
});

Deno.test("D113: a visible compaction remains the only row before a silent completion", () => {
  const compacted = record("compacted", 2, {
    category: "compaction",
    layout: "boundary",
    title: "Context compacted",
    state: {
      key: "completed",
      label: "Completed",
      facts: { active: false, terminal: true },
    },
  });
  const { rows, source } = fixture([compacted, idle]);
  const value = rows();
  assertEquals(value.keys, ["compacted"]);
  assertEquals(value.boundaries.get("compacted")?.compaction, true);
  assertEquals(value.boundaries.get("compacted")?.phase, "done");
  assertEquals(source.messageIDs, ["compacted", "idle"]);
});

Deno.test("2.414: mixed completion and helper context keep only the helper on the spine", () => {
  const completion = record("completed", 3, {
    title: "Execution succeeded",
    summary: { kind: "execution", noun: "run", plural: "runs" },
    completion: { placement: "footer" },
  });
  for (const title of ["General finished", "System"]) {
    const context = record("context", 4, {
      title,
      summary: { kind: "subagent", noun: "helper", plural: "helpers" },
    });
    const next = { ...footer, id: "next", time: { created: 5, completed: 6 } };
    const { rows, source } = fixture([footer, completion, context, next]);
    const value = rows();
    assertEquals(value.keys, [
      "reply:answer",
      "activity:context",
      "reply:next",
    ]);
    assertEquals(value.completions.get("reply:answer")?.members, ["completed"]);
    assertEquals(source.records.groups["activity:context"].members, [
      "context",
    ]);
    assertEquals(
      projectIntervalStops(
        source.records.groups["activity:context"],
        source.repliesByID,
      ).map((stop) => stop.label),
      [title],
    );
    assertEquals(source.messagesByID.completed.parts, completion.parts);
  }
});

Deno.test("2.306: several gaps behind one reply give one marker that carries the run", () => {
  const { rows, source } = fixture([footer, empty]);
  const reply = source.records.keys.find((key) => key !== empty.id)!;
  // gapKeys are newest first, as the transcript publishes them.
  const gapKeys = new Set(["gap:c", "gap:b", "gap:a"]);
  const records = {
    ...source.records,
    keys: [reply, "gap:a", empty.id, "gap:b", "gap:c"],
  };
  const shown = rows(false, { records, gapKeys });
  // The empty prompt between them isn't shown, so the gaps are one run.
  assertEquals(shown.keys, [reply, "gap:c"]);
  assertEquals(shown.gapRuns.get("gap:c"), ["gap:c", "gap:b", "gap:a"]);
  assertStrictEquals(rows(false, { records, gapKeys }, shown), shown);
});

Deno.test("2.306: gaps separated by shown content stay separate markers", () => {
  assertEquals(
    collapseAdjacentGaps(["gap:b", "reply", "gap:a"], ["gap:b", "gap:a"]),
    {
      keys: ["gap:b", "reply", "gap:a"],
      runs: new Map([["gap:b", ["gap:b"]], ["gap:a", ["gap:a"]]]),
    },
  );
});

Deno.test("2.306: one Load fills every gap of the run, newest first", async () => {
  // Each bridge pass reads part of the newest open gap; c needs two passes.
  let gaps = [
    { key: "gap:c", state: "idle", left: 2 },
    { key: "gap:b", state: "idle", left: 1 },
    { key: "gap:a", state: "idle", left: 1 },
  ];
  const bridged: string[] = [];
  await bridgeGapRun(["gap:c", "gap:b", "gap:a"], async (key) => {
    await Promise.resolve();
    bridged.push(key);
    gaps = gaps.flatMap((gap, at) =>
      at > 0 ? [gap] : gap.left > 1 ? [{ ...gap, left: gap.left - 1 }] : []
    );
  }, () => gaps);
  assertEquals(bridged, ["gap:c", "gap:c", "gap:b", "gap:a"]);
  assertEquals(gaps, []);
});

Deno.test("2.306: a failed or unchanged gap ends the run", async () => {
  const failed = [{ key: "gap:b", state: "failed" }];
  const calls: string[] = [];
  await bridgeGapRun(["gap:b"], (key) => {
    calls.push(key);
    return Promise.resolve();
  }, () => failed);
  assertEquals(calls, []);
  const stuck = [{ key: "gap:a", state: "idle" }];
  await bridgeGapRun(["gap:a"], (key) => {
    calls.push(key);
    return Promise.resolve();
  }, () => stuck);
  assertEquals(calls, ["gap:a"]);
});

Deno.test("2.453b: transcriptRowMeasurementKey invalidates on collapse, leadingWork, settledReplies, and fold changes", () => {
  const emptyCollapse: TurnPathCollapseState = {
    keys: [],
    folds: new Map(),
    members: new Map(),
    compactedIntervals: new Set(),
    settledReplies: new Set(),
    leadingWork: new Map(),
    leadingOwners: new Map(),
  };
  assertEquals(
    transcriptRowMeasurementKey({
      key: "gap:1",
      isGap: true,
      recordRevision: 3,
      completionRevision: 2,
      collapse: emptyCollapse,
    }),
    "gap:1",
  );
  const base = transcriptRowMeasurementKey({
    key: "reply:a",
    isGap: false,
    recordRevision: 1,
    completionRevision: 0,
    collapse: emptyCollapse,
  });
  assertEquals(base, "reply:a:1:0:0:0");

  const withCompletion = transcriptRowMeasurementKey({
    key: "reply:a",
    isGap: false,
    recordRevision: 1,
    completionRevision: 2,
    collapse: emptyCollapse,
  });
  assertEquals(withCompletion, "reply:a:1:2:0:0");

  const settledCollapse: TurnPathCollapseState = {
    ...emptyCollapse,
    settledReplies: new Set(["reply:a"]),
  };
  assertEquals(
    transcriptRowMeasurementKey({
      key: "reply:a",
      isGap: false,
      recordRevision: 1,
      completionRevision: 0,
      collapse: settledCollapse,
    }),
    "reply:a:1:0:1:0",
  );

  const leadingCollapse: TurnPathCollapseState = {
    ...settledCollapse,
    leadingWork: new Map([
      ["reply:a", {
        rowKeys: ["reply:work-1", "activity:1"],
        stops: [{
          id: "s1",
          kind: "tool",
          label: "Read",
          preview: "",
          occurrenceCount: 1,
        }],
      }],
    ]),
  };
  assertEquals(
    transcriptRowMeasurementKey({
      key: "reply:a",
      isGap: false,
      recordRevision: 1,
      completionRevision: 0,
      collapse: leadingCollapse,
    }),
    "reply:a:1:0:1:2:1",
  );

  const foldKey = "silent-turns:reply:work-1";
  const foldCollapse: TurnPathCollapseState = {
    ...emptyCollapse,
    folds: new Map([
      [foldKey, {
        key: foldKey,
        turns: [],
        actions: 4,
        errors: 1,
        badges: [],
        stops: [],
        rowKeys: ["reply:work-1", "reply:work-2"],
      }],
    ]),
  };
  assertEquals(
    transcriptRowMeasurementKey({
      key: foldKey,
      isGap: false,
      recordRevision: 0,
      completionRevision: 0,
      collapse: foldCollapse,
    }),
    "silent-turns:reply:work-1:fold:2:4:1",
  );
});
