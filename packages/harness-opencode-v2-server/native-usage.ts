// SPDX-License-Identifier: LGPL-3.0-only
import type { ModelFact, TokenFact, UsageCallFact } from "@otk/contract";
import type { Derived, HelperSummary } from "./native-derived.ts";
import {
  type NativeTurnTiming,
  TurnTimingAccumulator,
} from "./native-turn-timing.ts";
import type { ScalarMessage } from "./transcript-reads.ts";

type NativeUsage = NonNullable<ScalarMessage["usage"]>;
type UsageTool = NonNullable<UsageCallFact["tools"]>[number];
export interface UsageSummary {
  calls: number;
  cost: number | null;
  tokens: TokenFact;
  time?: UsageCallFact["time"];
  timing?: NativeTurnTiming;
  contextPeak: number | null;
}
export interface TurnUsageSnapshot {
  sessionID: string;
  turnID: string;
  revision: number;
  aggregation: "reported";
  summary: UsageSummary;
  calls: NativeUsage[];
}
interface ReportedContext {
  callID: string | null;
  agent?: string;
  model?: ModelFact & { provider: string };
  context?: TokenFact;
}
/** Durable native summary projected into the worker's legacy cache format. */
export interface DigestDelta {
  summary: {
    refreshing?: boolean;
    stale?: boolean;
    error?: string;
    state: "digesting" | "ready" | "unavailable";
    revision: number;
    digestedAt?: number;
    nativeUpdatedAt?: number;
    messageCount?: number;
    total?: Derived<UsageSummary>;
    last?: Derived<ReportedContext>;
  };
  helper?: HelperSummary | null;
  turns: { upsert: Record<string, Derived<UsageSummary>>; remove: string[] };
  deleted: { at: number; how: "otk" | "provider" } | null;
}

/** There is one saved header per native call. No live replacement or totals
 * ledger is needed: native SQL owns the summary and these rows own call detail. */
export function collectNativeUsageCalls(
  rows: readonly ScalarMessage[],
  turnID: string,
  settled: boolean,
): NativeUsage[] {
  return rows.flatMap(function detail({ usage, timing }) {
    if (usage?.turnID !== turnID) return [];
    let nativeTiming = usage.timing, completed = usage.completed;
    if (settled && timing) {
      const accumulator = new TurnTimingAccumulator();
      accumulator.add({ ...timing, terminal: true });
      completed = true;
      nativeTiming = accumulator.result();
    }
    return [{
      id: usage.id,
      ...(usage.sourceOrder !== undefined &&
        { sourceOrder: usage.sourceOrder }),
      turnID,
      model: { provider: usage.model.provider, model: usage.model.model },
      cost: usage.cost,
      completed,
      time: usage.time ? { ...usage.time } : undefined,
      ...(nativeTiming && { timing: nativeTiming }),
      tools: usage.tools?.map((tool) => ({ ...tool })) ?? [],
      tokens: { ...usage.tokens, cache: { ...usage.tokens.cache } },
    }];
  }).sort(function nativeOrder(a, b) {
    return a.sourceOrder !== undefined && b.sourceOrder !== undefined
      ? a.sourceOrder - b.sourceOrder
      : (a.time?.start ?? 0) - (b.time?.start ?? 0) || a.id.localeCompare(b.id);
  });
}

/** A selected native label replaces that exact call and tool identity. */
export function attachNativeUsageTools(
  calls: readonly NativeUsage[],
  labels: readonly { messageID: string; tool: UsageTool }[],
): void {
  const byID = new Map(calls.map((call) => [call.id, call]));
  for (const { messageID, tool } of labels) {
    const call = byID.get(messageID);
    if (!call) continue;
    const previous = call.tools?.find((item) => item.id === tool.id);
    if (previous?.name === tool.name && previous.summary === tool.summary) {
      continue;
    }
    const tools = new Map(call.tools?.map((item) => [item.id, item]));
    tools.set(tool.id, { ...tool });
    call.tools = [...tools.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
}
