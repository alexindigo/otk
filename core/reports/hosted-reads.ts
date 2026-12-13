// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionIdentityFact } from "@otk/contract";
import type { SessionIdentity } from "@otk/harness";

export function sessionIdentity(fact: SessionIdentityFact): SessionIdentity {
  return {
    id: fact.id,
    directory: fact.workspace?.kind === "directory"
      ? fact.workspace.path ?? ""
      : "",
    ...(fact.parentID !== undefined && { parentID: fact.parentID }),
  };
}
import type {
  SessionID,
  UsageCallFact,
  UsageReadResult,
  UsageTimingFact,
} from "@otk/contract";
import {
  canonicalRequest,
  type ContentClock,
  type TranscriptVersion,
  type TurnTiming,
  type TurnUsageDetail,
  type TurnUsageSnapshot,
  type UsageCallDetail,
  UsageLedger,
} from "@otk/protocol";
import { omitUndefined } from "./capability-data.ts";

export function usageReadFacts(
  { calls, aggregation, summary }: TurnUsageSnapshot,
): UsageReadResult {
  return omitUndefined({
    calls: calls.map(function fact({ turnID: _turnID, cost, ...call }) {
      return { ...call, cost: cost ?? undefined };
    }),
    aggregation,
    timing: summary.timing,
  });
}

/** Compare plain data independently of property order and omitted optionals. */
export function canonicalResult(value: unknown): string {
  return canonicalRequest(JSON.parse(JSON.stringify(value)));
}

/** A repeated result at one scope keeps its witness even when another scope changes. */
export class HostedRevisions {
  #revision = 0;
  #scopes = new Map<string, { content: string; revision: number }>();

  observe(key: string, result: unknown): number {
    const content = canonicalResult(result);
    const previous = this.#scopes.get(key);
    if (previous?.content === content) return previous.revision;
    const revision = ++this.#revision;
    this.#scopes.set(key, { content, revision });
    return revision;
  }
}

function usageTiming(fact?: UsageTimingFact): TurnTiming | undefined {
  if (!fact) return undefined;
  const { start, end, workingMs, terminal, reason, explanation } = fact;
  if (fact.state === "known" && end !== undefined && workingMs !== undefined) {
    return { state: "known", start, end, workingMs };
  }
  if (fact.state === "active" && workingMs !== undefined) {
    return { state: "active", start, workingMs };
  }
  if (fact.state === "unknown" && terminal !== undefined) {
    const known = reason === "migration" || reason === "missing-end";
    return omitUndefined({
      state: "unknown" as const,
      start,
      end,
      terminal,
      reason: known
        ? reason as "migration" | "missing-end"
        : "incomplete-evidence" as const,
      explanation,
    });
  }
}

function usageCall(turnID: string, fact: UsageCallFact): UsageCallDetail {
  return omitUndefined({
    id: fact.id,
    sourceOrder: fact.sourceOrder,
    turnID,
    model: { provider: fact.model.provider ?? "", model: fact.model.model },
    tokens: fact.tokens,
    cost: fact.cost ?? null,
    completed: fact.completed,
    time: fact.time,
    timing: usageTiming(fact.timing),
    tools: fact.tools,
  });
}

export function usageSnapshot(
  id: SessionID,
  turnID: string,
  result: UsageReadResult,
  revision: number,
): TurnUsageSnapshot {
  const calls = result.calls.map(function call(fact) {
    return usageCall(turnID, fact);
  });
  const ledger = new UsageLedger(
    id,
    calls,
    result.aggregation === "reported" ? "reported" : undefined,
  );
  const detail = ledger.detail(turnID, revision);
  const timing = usageTiming(result.timing);
  if (timing) detail.summary.timing = timing;
  return detail;
}

export function usageDetail(
  id: SessionID,
  turnID: string,
  result: UsageReadResult,
  clock: ContentClock,
  version: TranscriptVersion,
): TurnUsageDetail {
  return {
    ...usageSnapshot(id, turnID, result, version.revision),
    clock,
    version,
  };
}
