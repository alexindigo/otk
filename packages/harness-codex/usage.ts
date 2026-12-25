// SPDX-License-Identifier: LGPL-3.0-only
import type { TokenFact } from "@otk/contract";
import { finite, object } from "./values.ts";

/** Codex counts cached input inside input, and reasoning inside output. */
export function tokenFact(value: unknown): TokenFact | undefined {
  const usage = object(value);
  const input = finite(usage?.inputTokens),
    output = finite(usage?.outputTokens);
  if (input === undefined || output === undefined) return;
  const read = finite(usage?.cachedInputTokens) ?? 0;
  const write = finite(usage?.cacheWriteInputTokens) ?? 0;
  const reasoning = Math.min(
    finite(usage?.reasoningOutputTokens) ?? 0,
    output,
  );
  return {
    input: Math.max(0, input - read - write),
    output: output - reasoning,
    reasoning,
    cache: { read, write },
  };
}
