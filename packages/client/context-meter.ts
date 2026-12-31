// SPDX-License-Identifier: LGPL-3.0-only
import type { Message, ModelCatalog } from "@otk/protocol";
import { reportedTokens } from "./session-summary.ts";

/** Latest reported context footprint, not the sum of repeated prompt inputs.
 * Charged session/turn totals belong to the usage owner. The
 * denominator belongs to the same reported model, never the next prompt. */
export function contextMeter(
  messages: readonly Message[],
  catalog?: ModelCatalog,
): {
  tokens?: number;
  limit?: number;
  fraction?: number;
} {
  const replies = messages.filter((m) => m.role === "assistant");
  const latest = replies.findLast((m) =>
    reportedTokens(m.tokens) !== undefined
  );
  const tokens = latest && reportedTokens(latest.tokens);
  const model = latest?.model;
  const limit = model &&
    catalog?.providers.find((p) => p.id === model.provider)
      ?.models.find((m) => m.id === model.model)?.contextLimit;
  return {
    ...(latest
      ? {
        tokens,
      }
      : {}),
    ...(tokens !== undefined && limit !== undefined && Number.isFinite(limit) &&
        limit > 0
      ? { limit, fraction: Math.min(1, Math.max(0, tokens / limit)) }
      : {}),
  };
}
