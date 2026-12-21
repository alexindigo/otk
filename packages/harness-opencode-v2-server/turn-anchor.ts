// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { record, text } from "./map.ts";

export type TurnAnchorSyntheticSource = "subagent" | "shell";

export function isSyntheticTurnAnchorSource(
  source: unknown,
): source is TurnAnchorSyntheticSource {
  return source === "subagent" || source === "shell";
}

export function syntheticSourceFromMetadata(
  metadata: unknown,
): TurnAnchorSyntheticSource | undefined {
  const source = text(record(metadata).source);
  return isSyntheticTurnAnchorSource(source) ? source : undefined;
}

/** Real user prompts and turn-triggering background completions (subagent or
 * shell) advance the reply/turn anchor. Generic or retry-continuation synthetic
 * rows stay anchored to the surrounding turn. */
export function isTurnAnchorMessage(row: {
  type: string;
  syntheticSource?: unknown;
  metadata?: unknown;
}): boolean {
  if (row.type === "user") return true;
  if (row.type !== "synthetic") return false;
  return isSyntheticTurnAnchorSource(
    row.syntheticSource ?? syntheticSourceFromMetadata(row.metadata),
  );
}

/** SQL predicate matching turn-anchor rows in native `session_message`. */
export function turnAnchorSQL(alias: string): string {
  return `(${alias}.type='user' OR (${alias}.type='synthetic' AND json_valid(${alias}.data) AND json_extract(${alias}.data,'$.metadata.source') IN ('subagent','shell')))`;
}

/** Extract `syntheticSource` from a serialized `opcv2_transcript_header.scalar`. */
export function parseScalarSyntheticSource(
  scalar: unknown,
): TurnAnchorSyntheticSource | undefined {
  if (typeof scalar !== "string") return undefined;
  try {
    const source = record(parseJson(scalar)).syntheticSource;
    return isSyntheticTurnAnchorSource(source) ? source : undefined;
  } catch {
    return undefined;
  }
}
