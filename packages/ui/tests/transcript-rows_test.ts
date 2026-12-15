// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { createTranscriptInteraction, projectTranscript } from "@otk/client";
import { type Activity, DEFAULT_PREFS, type Message } from "@otk/protocol";
import { PartRegistry } from "../registries/renderers.ts";
import { projectRenderableTranscriptRows } from "../components/transcript-rows.ts";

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
