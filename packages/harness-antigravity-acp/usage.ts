// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact } from "@otk/contract";
import { object } from "./acp.ts";

function counter(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
}

function optionalCounter(value: unknown): number | undefined {
  return value === undefined ? 0 : counter(value);
}

export function promptTokens(
  usage: unknown,
): MessageFact["tokens"] | undefined {
  const row = object(usage);
  if (!row) return;
  const input = counter(row.inputTokens);
  const output = counter(row.outputTokens);
  const thought = optionalCounter(row.thoughtTokens);
  const read = optionalCounter(row.cachedReadTokens);
  const write = optionalCounter(row.cachedWriteTokens);
  if (
    input === undefined || output === undefined || thought === undefined ||
    read === undefined || write === undefined
  ) return;
  const reasoning = Math.min(thought, output);
  return {
    input,
    output: output - reasoning,
    reasoning,
    cache: { read, write },
  };
}
