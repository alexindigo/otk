// SPDX-License-Identifier: LGPL-3.0-only
import { derivedValue, isAssistantTerminal } from "@otk/protocol";
import type {
  AssistantMessage,
  Derived,
  Message,
  OutcomeTime,
  TurnTiming,
  UsageSummary,
} from "@otk/protocol";
import type { TranscriptReply } from "./transcript-projection.ts";
import { countLabel } from "./count.ts";
import { type TokenCount, tokenCount, usageCost } from "./usage.ts";
import { reportedTokens } from "./session-summary.ts";
import { elapsed, metaList, type TimeText } from "./format.ts";
import type { EntityFact } from "./entity-facts.ts";

export const UNKNOWN_TIME = "Time unknown";
export type TimeValue =
  | { state: "known"; lead?: string; time: TimeText }
  | { state: "counting"; lead?: string; time?: TimeText }
  | { state: "unknown"; explanation: string };
export function unknownTime(explanation?: string): TimeValue {
  return {
    state: "unknown",
    explanation: explanation ?? "The recorded timing evidence is incomplete.",
  };
}
export const timingExplanation = (
  timing: TurnTiming | undefined,
): string | undefined =>
  timing?.state === "unknown"
    ? timing.explanation ??
      (timing.reason === "migration"
        ? "The timing was lost when opencode migrated this session."
        : "The recorded timing evidence is incomplete.")
    : undefined;

export function workingTimeValue(
  timing: TurnTiming | number | undefined,
  pending = timing === undefined ||
    typeof timing !== "number" && timing.state === "active",
  form: "fact" | "column" = "fact",
): TimeValue {
  const value = typeof timing === "number"
    ? timing
    : timing?.state === "known" || timing?.state === "active"
    ? timing.workingMs
    : undefined;
  const lead = form === "fact" ? "Worked for" : undefined;
  const wording = lead ? { lead } : {};
  const time = value === undefined ? undefined : elapsed(value);
  if (pending) {
    const zero = time?.parts.length === 1 && time.parts[0].unit === "s" &&
      time.parts[0].value === "0";
    return time && !zero
      ? { state: "counting", ...wording, time }
      : { state: "counting" };
  }
  return time ? { state: "known", ...wording, time } : unknownTime(
    typeof timing === "number" ? undefined : timingExplanation(timing),
  );
}
/** Entity scopes use the same wording and finality presenter as message facts. */
export function entityTimeValue(
  fact: EntityFact,
  explanation?: string,
): TimeValue {
  return fact.final && !fact.known
    ? unknownTime(explanation)
    : workingTimeValue(fact.known ? fact.value : undefined, !fact.final);
}
/** Footer facts have one presentation owner; views do not classify evidence. */
export function messageTimeValue(time: MessagePresentation["time"]): TimeValue {
  if (time?.timing?.state === "unknown") {
    return unknownTime(
      time.timing.reason === "migration"
        ? timingExplanation(time.timing)
        : time.outcome?.state === "unknown"
        ? time.outcome.reason
        : timingExplanation(time.timing),
    );
  }
  return workingTimeValue(
    time?.timing,
    !time || time.counting || time.fallback === "counting...",
  );
}

export const messageOutcomeAt = (
  time: MessagePresentation["time"],
): number | undefined =>
  time?.outcome?.state === "known" ? time.outcome.at : undefined;

export interface ReplyAgentSource {
  messageID: string;
  turnID?: string;
  agent: string;
  model?: AssistantMessage["model"];
}

/** One footer projection: the primary slot and the optional overflow slots. */
export interface ReplyAgentSummary {
  readonly leading?: ReplyAgentSource;
  readonly additional: readonly ReplyAgentSource[];
}

export function replyAgentSummary(
  message: Message,
  segments: TranscriptReply["segments"],
): ReplyAgentSummary {
  const [leading, ...additional] = message.role === "assistant"
    ? replyAgents(segments)
    : [];
  return { leading, additional };
}

/** Unknown or legacy empty attribution has no agent label. */
export function normalizedReplyAgent(agent?: string): string | undefined {
  const value = agent?.trim();
  return value ? value : undefined;
}

/** Model call identity is independent of whether the call has visible prose. */
export function replyAgents(
  segments: TranscriptReply["segments"],
): ReplyAgentSource[] {
  const first = new Map<string, ReplyAgentSource>();
  for (const { agent, messageID, turnID, model, time } of segments) {
    const name = normalizedReplyAgent(agent);
    if (!name || !time || first.has(name)) continue;
    first.set(name, { agent: name, messageID, turnID, model });
  }
  return [...first.values()];
}

/** Read the whole-turn digest once; modes only vary unavailable labels. */
function footerUsage(summary?: Derived<UsageSummary>): FooterUsage {
  const value = derivedValue(summary);
  const tokens = value && reportedTokens(value.tokens);
  return {
    summary,
    timing: value?.timing,
    unavailable: summary?.state === "unavailable"
      ? "Usage unavailable"
      : "Digesting...",
    calls: value && countLabel(value.calls, "model call"),
    tokens: tokens === undefined ? undefined : tokenCount(tokens, "compact"),
    cost: value?.cost == null ? undefined : usageCost(value.cost),
    exactCost: value?.cost == null ? undefined : usageCost(value.cost, "exact"),
  };
}

export function turnUsageLabel(
  usage: NonNullable<MessagePresentation["usage"]>,
  showCost: boolean,
): { summary: string; label: string; parts: (string | TokenCount)[] } {
  const parts = usage.calls
    ? [
      usage.calls,
      usage.tokens ?? "Tokens unavailable",
      ...(showCost ? [usage.cost ?? "Cost unavailable"] : []),
    ]
    : [usage.unavailable];
  const summary = metaList(
    parts.map((part) => typeof part === "string" ? part : part.label),
  );
  return {
    parts,
    summary,
    label: `Turn usage: ${summary}${
      showCost && usage.exactCost ? `; exact cost ${usage.exactCost}` : ""
    }`,
  };
}

export interface FooterUsage {
  summary?: Derived<UsageSummary>;
  timing?: TurnTiming;
  unavailable: string;
  calls?: string;
  tokens?: TokenCount;
  cost?: string;
  exactCost?: string;
}

export interface MessagePresentation {
  streaming: boolean;
  progress: boolean;
  time?: {
    timing?: TurnTiming;
    fallback?: "counting...";
    counting?: boolean;
    outcome?: OutcomeTime;
  };
  usage?: FooterUsage;
  agentSummary?: ReplyAgentSummary;
  facts: (string | TokenCount)[];
}
/** Presentation authority is separate from native lifecycle evidence. Frozen
 * copies retain that evidence verbatim, but cannot imply continuing work. */
export function messagePresentation(
  message: Message,
  summary?: Derived<UsageSummary>,
  mode: "live" | "saved" = "live",
  activeRecord = false,
  footer?: { segments: TranscriptReply["segments"]; showCost?: boolean },
): MessagePresentation {
  const usage = footerUsage(summary);
  const agentSummary = footer
    ? replyAgentSummary(message, footer.segments)
    : undefined;
  const streaming = mode === "live" && message.role === "assistant" &&
    !isAssistantTerminal(message);
  if (mode === "live") {
    return {
      streaming,
      progress: streaming || activeRecord,
      time: {
        timing: usage.timing,
        fallback: !usage.timing && summary?.state !== "unavailable"
          ? "counting..."
          : undefined,
        ...(usage.timing && usage.timing.state !== "unknown" &&
            (usage.timing.state === "active" ||
              summary?.state === "known" && !summary.final)
          ? { counting: true }
          : {}),
        ...(!streaming && message.role !== "user" && message.outcomeTime
          ? { outcome: message.outcomeTime }
          : {}),
      },
      usage,
      agentSummary,
      facts: [],
    };
  }
  const facts = [
    usage.calls,
    usage.tokens,
    footer?.showCost ? usage.cost : undefined,
  ]
    .filter((fact): fact is string | TokenCount => fact !== undefined);
  return {
    streaming: false,
    progress: false,
    facts,
    agentSummary,
    ...(usage.timing?.state === "known" ||
        message.role !== "user" && message.outcomeTime
      ? {
        time: {
          timing: usage.timing,
          ...(message.role !== "user" && message.outcomeTime
            ? { outcome: message.outcomeTime }
            : {}),
        },
      }
      : {}),
  };
}

/** Cost is a known-only fact as well; callers pass the same show-cost preference
 * used by live usage without turning absent reports into placeholders. */
export function savedCost(
  summary: Derived<UsageSummary> | undefined,
): string | undefined {
  return footerUsage(summary).cost;
}
