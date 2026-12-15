// SPDX-License-Identifier: LGPL-3.0-only
import type { OutcomeTimeFact } from "@otk/contract";

/** Producers normalize native clocks once. Never substitute observation time. */
export function outcomeTime(clocks: {
  completed?: number;
  error?: number;
  parts?: readonly (number | undefined)[];
  event?: number;
}): OutcomeTimeFact {
  const valid = (at: number | undefined): at is number =>
    at !== undefined && Number.isSafeInteger(at) && at >= 0;
  for (const source of ["completed", "error"] as const) {
    const at = clocks[source];
    if (valid(at)) return { state: "known", at, source };
  }
  const parts = clocks.parts?.filter(valid);
  if (parts?.length) {
    return {
      state: "known",
      at: parts.reduce((a, b) => Math.max(a, b)),
      source: "part",
    };
  }
  if (valid(clocks.event)) {
    return { state: "known", at: clocks.event, source: "event" };
  }
  return {
    state: "unknown",
    reason: "No native completion, error or part timestamp was recorded.",
  };
}
