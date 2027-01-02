// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  applyTurnTimingOverride,
  messagePresentation,
  messageTimeValue,
  normalizedReplyAgent,
  replyAgents,
  replyAgentSummary,
  turnUsageLabel,
} from "../message-presentation.ts";
import { entityPillLabel, sessionFactMetadata } from "../entity-facts.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";
import {
  createSessionActivityCut,
  projectTurnActivity,
  savedTurnActivity,
} from "../activity-cut.ts";
import {
  type AssistantMessage,
  knownDerived,
  type UsageSummary,
} from "@otk/protocol";

const reply: AssistantMessage = {
  id: "a",
  sessionID: "s",
  role: "assistant",
  replyTo: "p",
  time: { created: 1, completed: 2 },
  agent: "build",
  model: { provider: "fixture", model: "model" },
  tokens: {
    input: null,
    output: null,
    reasoning: null,
    cache: { read: null, write: null },
  },
  cost: null,
  interrupted: false,
  parts: [],
};
Deno.test("settled message timing never presents unfinished digestion as counting", () => {
  for (const summary of [undefined, { state: "pending" } as const]) {
    const time = messagePresentation(reply, summary).time;
    assertEquals(time?.fallback, undefined);
    assertEquals(messageTimeValue(time).state, "unknown");
  }
  const unavailable = messagePresentation(reply, { state: "unavailable" }).time;
  assertEquals(unavailable?.fallback, undefined);
  assertEquals(messageTimeValue(unavailable).state, "unknown");
  const timing = {
    state: "unknown" as const,
    terminal: true,
    start: 1,
    reason: "migration" as const,
  };
  const summary: UsageSummary = {
    calls: 1,
    tokens: reply.tokens,
    cost: null,
    contextPeak: null,
    timing,
  };
  assertEquals(
    messagePresentation(reply, knownDerived(summary, "fixture", 1)).time
      ?.timing,
    timing,
  );
});
Deno.test("digest finality does not reopen measured execution timing", () => {
  const summary: UsageSummary = {
    calls: 1,
    tokens: reply.tokens,
    cost: null,
    contextPeak: null,
    timing: { state: "known", start: 1, end: 2, workingMs: 1 },
  };
  assertEquals(
    Reflect.get(
      messagePresentation(reply, knownDerived(summary, "fixture", 1, false))
        .time!,
      "counting",
    ),
    undefined,
  );
  assertEquals(
    Reflect.get(
      messagePresentation(reply, knownDerived(summary, "fixture", 1, true))
        .time!,
      "counting",
    ),
    undefined,
  );
});

Deno.test("turn activity overrides stale headers and active digest timing", () => {
  const unfinished = { ...reply, time: { created: 1 } };
  const timing = { state: "active" as const, start: 1, workingMs: 100 };
  const summary = knownDerived(
    {
      calls: 1,
      tokens: reply.tokens,
      cost: null,
      contextPeak: null,
      timing,
    },
    "fixture",
    1,
    false,
  );
  const saved = savedTurnActivity();
  const value = messagePresentation(
    unfinished,
    summary,
    "live",
    true,
    undefined,
    saved,
  );
  assertEquals(value.streaming, false);
  assertEquals(value.progress, false);
  assertEquals(messageTimeValue(value.time).state, "known");
  const live = projectTurnActivity(
    createSessionActivityCut(undefined, undefined, true),
    {
      isActiveTurn: true,
      isTailSlice: true,
      messageTerminal: false,
      hasActiveRecord: false,
    },
  );
  assertEquals(
    messagePresentation(unfinished, undefined, "live", false, undefined, live)
      .time?.fallback,
    "counting...",
  );
  const counting = messagePresentation(
    unfinished,
    summary,
    "live",
    false,
    undefined,
    live,
  );
  const suppressed = applyTurnTimingOverride(
    counting,
    timing,
    saved,
  );
  assertEquals(suppressed.streaming, false);
  assertEquals(suppressed.progress, false);
  assertEquals(messageTimeValue(suppressed.time).state, "known");
  assertEquals(
    applyTurnTimingOverride(counting, undefined, saved).time?.counting,
    false,
  );
  assertEquals(
    applyTurnTimingOverride(counting, {
      state: "known",
      start: 1,
      end: 2,
      workingMs: 1,
    }, live).progress,
    false,
  );
  assertEquals(applyTurnTimingOverride(counting, undefined, live), counting);
  assertEquals(
    messageTimeValue(
      applyTurnTimingOverride(counting, timing, live).time,
    ).state,
    "counting",
  );
});

Deno.test("reply metadata carries one fact per agent, including tool-only calls", () => {
  const calls = [...Array<string>(20).fill("build"), "plan", "build"].map(
    (agent, i) => ({
      messageID: `call-${i}`,
      agent,
      time: { created: i },
      parts: [{ kind: "meta" as const, id: `part-${i}` }],
    }),
  );
  const facts = replyAgents(calls);
  assertEquals(
    facts.map(({ agent, messageID }) => [agent, messageID]),
    [
      ["build", "call-0"],
      ["plan", "call-20"],
    ],
  );
  const expected = { leading: facts[0], additional: [facts[1]] };
  for (const mode of ["live", "saved"] as const) {
    const view = messagePresentation(reply, undefined, mode, false, {
      segments: calls,
    });
    assertEquals(view.agentSummary, expected);
  }
  assertEquals(replyAgentSummary(reply, calls), expected);
});

Deno.test("live usage and a saved footer share reported facts, not placeholders", () => {
  const result = knownDerived(
    {
      calls: 2,
      tokens: {
        input: 12,
        output: 3,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0.01234,
      contextPeak: null,
    } satisfies UsageSummary,
    "fixture",
    1,
  );
  const live = messagePresentation(reply, result).usage!;
  const saved = messagePresentation(reply, result, "saved", false, {
    segments: [],
    showCost: true,
  });
  assertEquals(saved.facts, [
    "2 model calls",
    { display: "15", label: "15 tokens" },
    "$0.01",
  ]);
  assertEquals(
    turnUsageLabel(live, true).summary,
    "2 model calls · 15 tokens · $0.01",
  );
  assertEquals(messagePresentation(reply, undefined, "saved").facts, []);
  assertEquals(
    turnUsageLabel(messagePresentation(reply).usage!, false).summary,
    "Digesting...",
  );
});

Deno.test("empty and whitespace assistant agents produce no reply agent pill or segment agent", () => {
  assertEquals(normalizedReplyAgent(undefined), undefined);
  assertEquals(normalizedReplyAgent(""), undefined);
  assertEquals(normalizedReplyAgent(" \t\n "), undefined);
  assertEquals(normalizedReplyAgent("  build  "), "build");
  assertEquals(entityPillLabel(""), undefined);
  assertEquals(entityPillLabel("   "), undefined);
  assertEquals(entityPillLabel("  plan "), "plan");

  const calls = [
    {
      messageID: "empty",
      agent: "",
      time: { created: 0 },
      parts: [{ kind: "meta" as const, id: "p0" }],
    },
    {
      messageID: "spaces",
      agent: "  \t ",
      time: { created: 1 },
      parts: [{ kind: "meta" as const, id: "p1" }],
    },
  ];
  assertEquals(replyAgents(calls), []);
  assertEquals(replyAgentSummary({ ...reply, agent: "" }, calls), {
    leading: undefined,
    additional: [],
  });

  const mixed = [
    ...calls,
    {
      messageID: "named",
      agent: "  plan ",
      time: { created: 2 },
      parts: [{ kind: "meta" as const, id: "p2" }],
    },
  ];
  assertEquals(
    replyAgents(mixed).map(({ agent, messageID }) => [agent, messageID]),
    [["plan", "named"]],
  );

  const projection = createTranscriptProjection();
  projection.reset([{
    ...reply,
    id: "acp:20:user:assistant",
    agent: "",
    model: undefined,
    time: { created: 0 },
  }]);
  const projected = Object.values(projection.state.repliesByID)[0];
  assertEquals(projected?.segments[0]?.agent, undefined);
  assertEquals(
    replyAgentSummary(
      { ...reply, id: "acp:20:user:assistant", agent: "" },
      projected?.segments ?? [],
    ),
    { leading: undefined, additional: [] },
  );

  assertEquals(
    sessionFactMetadata(
      {
        title: "Amnesia",
        agent: "  ",
        digest: {
          last: knownDerived({ agent: "", messageID: "a", at: 1 }, "f", 1),
        },
      } as Parameters<typeof sessionFactMetadata>[0],
    ),
    { title: "Amnesia", agent: undefined },
  );
});
