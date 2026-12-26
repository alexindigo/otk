// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact, UsageReadResult } from "@otk/contract";

/** The SDK reports one running total. A turn costs what the total grew by; when
 * the start is unknown or the total was reset, nothing is claimed. */
export class CostMeter {
  constructor(private total?: number) {}

  take(total: number | undefined): number | undefined {
    const before = this.total;
    this.total = total;
    return total === undefined || before === undefined || total < before
      ? undefined
      : total - before;
  }
}

/** The model calls of one turn. A turn's cost is on its last reply, because
 * Claude Code does not split it. */
export function turnUsage(
  messages: readonly MessageFact[],
  turnID: string,
): UsageReadResult {
  const none = {
    input: null,
    output: null,
    reasoning: null,
    cache: { read: null, write: null },
  };
  return {
    aggregation: "reported",
    calls: messages.filter(({ id, role, replyTo }) =>
      role === "assistant" && (replyTo ?? id) === turnID
    ).map((message) => ({
      id: message.id,
      sourceOrder: message.sourceOrder,
      model: message.model ?? { model: "" },
      tokens: message.tokens ?? none,
      ...(typeof message.cost === "number" && { cost: message.cost }),
      completed: message.time.completed !== undefined,
      time: { start: message.time.created, end: message.time.completed },
      tools: message.parts.flatMap(({ call }) =>
        call ? [{ id: call.callID, name: call.sourceName ?? call.kind }] : []
      ),
    })),
  };
}
