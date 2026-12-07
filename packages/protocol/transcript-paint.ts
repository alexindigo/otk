// SPDX-License-Identifier: LGPL-3.0-only
import { isSessionID } from "./session-id.ts";

/** Diagnostics only: no keys, titles, paths, or bodies cross this boundary. */
export interface TranscriptPaintWitness {
  sessionID: string;
  temperature: "screen" | "warm" | "cold";
  /** Acquired native messages, which may be absent for an actionable row. */
  messageCount: number;
  groupedKeysCount: number;
  virtualRange: { start: number; end: number; mounted: number } | null;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Construct the allowlisted journal record; never spread browser input. */
export function transcriptPaintWitness(
  input: unknown,
): TranscriptPaintWitness | undefined {
  const value = record(input);
  if (!value) return;
  const {
    sessionID,
    temperature,
    messageCount,
    groupedKeysCount,
    scrollTop,
    scrollHeight,
    clientHeight,
  } = value;
  if (
    !isSessionID(sessionID) ||
    temperature !== "screen" && temperature !== "warm" &&
      temperature !== "cold" ||
    !count(messageCount) || !count(groupedKeysCount) ||
    (!messageCount && !groupedKeysCount) ||
    typeof scrollTop !== "number" || !Number.isFinite(scrollTop) ||
    !count(scrollHeight) || !count(clientHeight) || !clientHeight
  ) return;
  let virtualRange: TranscriptPaintWitness["virtualRange"] = null;
  if (value.virtualRange !== null) {
    const range = record(value.virtualRange);
    if (
      !range || !count(range.start) || !count(range.end) ||
      range.start > range.end || !count(range.mounted)
    ) return;
    virtualRange = {
      start: range.start,
      end: range.end,
      mounted: range.mounted,
    };
  }
  return {
    sessionID,
    temperature,
    messageCount,
    groupedKeysCount,
    virtualRange,
    scrollTop,
    scrollHeight,
    clientHeight,
  };
}
