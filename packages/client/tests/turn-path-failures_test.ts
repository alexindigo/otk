// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { Part, PublicFailure, RunStatus } from "@otk/protocol";
import {
  isExecutionStoppingRunFailure,
  projectReplyTurnPath,
  runLastSegmentOrdinal,
  selectExecutionStoppingFailures,
} from "../turn-path.ts";
import {
  aggregateTurnPathBadges,
  isStopFoldBreakout,
  partitionProgressiveTurnSteps,
} from "../turn-path-collapse.ts";

const failure: PublicFailure = {
  code: "native.execution",
  retry: "none",
  diagnosticID: "terminal-provider",
  facts: { reason: "Provider quota exhausted. Choose another model." },
};
const failed = {
  key: "failed",
  lane: "action" as const,
  label: "Run grep",
  failed: true,
  partIDs: ["failed"],
  failureReason: "Exit code 1: no matches\nFull diagnostic output.",
};
const status: RunStatus = {
  turnID: "turn",
  at: 10,
  state: "failed",
  cause: "Provider stopped",
};
const tool: Part = {
  id: "failed",
  kind: "tool",
  call: {
    tool: "bash",
    callID: "failed",
    status: "error",
    command: "grep needle missing.txt",
    error: failed.failureReason,
    output: "Complete shell output",
    time: { start: 1, end: 2 },
  },
};
const prose: Part = {
  id: "text",
  kind: "text",
  synthetic: false,
  blocks: [{ b: "paragraph", inline: [{ i: "text", text: "Recovered." }] }],
};
const later: Part = {
  ...tool,
  id: "later",
  call: {
    ...tool.call,
    callID: "later",
    status: "completed",
    error: undefined,
  },
};

Deno.test("execution-stopping classification separates recovered tools from terminal failures", () => {
  const context = { hasLaterActivity: false, hasProseAfter: false };
  assertEquals(isExecutionStoppingRunFailure(failed, context), false);
  assertEquals(
    isExecutionStoppingRunFailure(failed, { ...context, runStatus: status }),
    true,
  );
  assertEquals(
    isExecutionStoppingRunFailure({ ...failed, failure }, context),
    true,
  );
  for (const recovery of ["hasLaterActivity", "hasProseAfter"] as const) {
    assertEquals(
      isExecutionStoppingRunFailure({ ...failed, failure }, {
        ...context,
        runStatus: status,
        [recovery]: true,
      }),
      false,
    );
  }
  assertEquals(
    isExecutionStoppingRunFailure({ ...failed, failed: false }, {
      ...context,
      runStatus: status,
    }),
    false,
  );
});

Deno.test("shared failure selection follows source order across segments and ignores bookkeeping", () => {
  const nativeFailure = { ...failed, failure };
  for (
    const next of [
      prose,
      later,
      {
        id: "thought",
        kind: "reasoning",
        title: "Continue",
        blocks: [],
        time: { start: 3, end: 4 },
      } satisfies Part,
    ]
  ) {
    assertEquals(
      selectExecutionStoppingFailures([nativeFailure], {
        runStatus: status,
        segments: [
          { messageID: "a", parts: [tool] },
          { messageID: "b", parts: [next] },
        ],
      }),
      [],
    );
  }
  const segments = [{
    messageID: "a",
    parts: [
      prose,
      tool,
      {
        id: "bookkeeping",
        kind: "meta",
      } satisfies Part,
    ],
  }];
  assertEquals(
    selectExecutionStoppingFailures([failed], { runStatus: status, segments }),
    [failed],
  );
  assertEquals(
    selectExecutionStoppingFailures([nativeFailure], { segments }),
    [nativeFailure],
  );
  // A grouped failure is recovered only after its final occurrence.
  const grouped = { ...nativeFailure, partIDs: ["failed", "later"] };
  assertEquals(
    selectExecutionStoppingFailures([grouped], {
      runStatus: status,
      segments: [{ messageID: "a", parts: [tool, prose, later] }],
    }),
    [grouped],
  );
});

Deno.test("recovered failures preserve chronological steps, details, payloads and fold error badges", () => {
  const runs = [failed, { ...failed, key: "later", partIDs: ["later"] }];
  const segments = [{ messageID: "a", parts: [tool, prose, later] }];
  const path = projectReplyTurnPath({ ownerID: "a", runs, segments });
  assertEquals(path.before.map((stop) => stop.runKey), ["failed"]);
  assertEquals(path.after.map((stop) => stop.runKey), ["later"]);
  const stop = path.before[0];
  assertEquals(stop.kind, "error");
  assertEquals(stop.executionState, "completed");
  assertEquals(stop.detail, failed.failureReason);
  assertEquals(stop.toolDetails?.[0].input?.text, "grep needle missing.txt");
  assertEquals(stop.toolDetails?.[0].output?.text, "Complete shell output");
  assertEquals(isStopFoldBreakout(stop), false);
  assertEquals(selectExecutionStoppingFailures(runs, { segments }), []);
  const liveFold = partitionProgressiveTurnSteps([
    ...path.before,
    ...path.after,
    {
      ...stop,
      id: "active",
      kind: "tool" as const,
      executionState: "live" as const,
    },
  ], false);
  assertEquals(liveFold.completedPrefix.length, 2);
  assertEquals(liveFold.liveTail.map((step) => step.id), ["active"]);
  const fold = partitionProgressiveTurnSteps(
    [...path.before, ...path.after],
    true,
  );
  assertEquals(fold.segments[0].kind, "fold");
  assertEquals(aggregateTurnPathBadges(fold.completedPrefix), [{
    kind: "error",
    count: 2,
    label: "2 errors",
    details: [
      "Run grep - Exit code 1: no matches Full diagnostic output. (2)",
    ],
    tooltip:
      "2 errors\n- Run grep - Exit code 1: no matches Full diagnostic output. (2)",
  }]);
});

Deno.test("execution-stopping failures are omitted from steps and selected for the reply end", () => {
  const segments = [{ messageID: "a", parts: [prose, tool] }];
  const context = { runStatus: status, segments };
  assertEquals(selectExecutionStoppingFailures([failed], context), [failed]);
  const path = projectReplyTurnPath({
    ownerID: "a",
    runs: [failed],
    ...context,
  });
  assertEquals(path.before, []);
  assertEquals(path.after, []);
});

Deno.test("recovered native execution failures retain their full records in the step path", () => {
  const native: Part = {
    id: "failed",
    kind: "external",
    name: "fixture/execution-failure",
    failure,
  };
  const run = { ...failed, failure };
  const context = {
    runStatus: status,
    segments: [{ messageID: "a", parts: [native, prose] }],
  };
  assertEquals(selectExecutionStoppingFailures([run], context), []);
  const path = projectReplyTurnPath({ ownerID: "a", runs: [run], ...context });
  assertEquals(path.before[0].executionState, "completed");
  assertEquals(path.before[0].records?.[0].part, native);
});

Deno.test("runLastSegmentOrdinal returns max ordinal across run parts or -1 when absent", () => {
  const ordinals = new Map<string, number>([["a", 1], ["b", 4], ["c", 2]]);
  assertEquals(
    runLastSegmentOrdinal({ partIDs: ["a", "b", "c"] }, ordinals),
    4,
  );
  assertEquals(runLastSegmentOrdinal({ partIDs: ["missing"] }, ordinals), -1);
  assertEquals(runLastSegmentOrdinal({ partIDs: [] }, ordinals), -1);
});

Deno.test("selectExecutionStoppingFailures ignores out-of-slice runs and projectReplyTurnPath anchors recovery to replySegments", () => {
  const slice0Segments = [{ messageID: "a", parts: [tool] }];
  const slice1Segments = [{ messageID: "b", parts: [prose] }];
  const fullSegments = [...slice0Segments, ...slice1Segments];
  const nativeFailure = { ...failed, failure };

  // A failed run from slice 0 whose parts are absent from slice 1 is never promoted on slice 1.
  assertEquals(
    selectExecutionStoppingFailures([nativeFailure], {
      runStatus: status,
      segments: slice1Segments,
    }),
    [],
  );

  // Against fullSegments, the slice 0 failure is recovered by slice 1 prose.
  assertEquals(
    selectExecutionStoppingFailures([nativeFailure], {
      runStatus: status,
      segments: fullSegments,
    }),
    [],
  );

  // Without replySegments, slice 0 alone would treat the failure as execution-stopping;
  // passing replySegments keeps the recovered failure on slice 0's chronological spine.
  const slice0Path = projectReplyTurnPath({
    ownerID: "question-turn:a",
    segments: slice0Segments,
    replySegments: fullSegments,
    runs: [nativeFailure],
    runStatus: status,
  });
  assertEquals(slice0Path.before.length, 1);
  assertEquals(slice0Path.before[0].kind, "error");
  assertEquals(slice0Path.before[0].executionState, "completed");
});
