// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import { isSessionID, type ViewLease } from "@otk/protocol";

function viewIdentities(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((id) => !isSessionID(id))) {
    throw new HarnessError("params", "Expected qualified view identities");
  }
  return [...new Set(value)] as string[];
}

export function viewLease(raw: Record<string, unknown>): ViewLease {
  const watermark = raw.attentionWatermark;
  if (
    !Number.isSafeInteger(raw.epoch) || Number(raw.epoch) < 0 ||
    raw.directory !== undefined && typeof raw.directory !== "string" ||
    raw.selected !== undefined && !isSessionID(raw.selected) ||
    watermark !== undefined &&
      (typeof watermark !== "number" || !Number.isSafeInteger(watermark) ||
        watermark < 0) ||
    raw.historyNeighbors !== undefined &&
      (!Array.isArray(raw.historyNeighbors) ||
        raw.historyNeighbors.length > 2) ||
    raw.query !== undefined && typeof raw.query !== "string"
  ) {
    throw new HarnessError("params", "Invalid view lease");
  }
  return {
    epoch: Number(raw.epoch),
    directory: raw.directory as string | undefined,
    selected: raw.selected as string | undefined,
    attentionWatermark: watermark,
    crumbs: viewIdentities(raw.crumbs),
    rows: viewIdentities(raw.rows),
    references: raw.references === undefined
      ? undefined
      : viewIdentities(raw.references),
    historyNeighbors: raw.historyNeighbors === undefined
      ? undefined
      : viewIdentities(raw.historyNeighbors),
    query: raw.query as string | undefined,
  };
}

export function sessionID(
  params: Record<string, unknown>,
  key = "sessionID",
  optional = false,
): string | undefined {
  const value = text(params, key, optional);
  if (optional && value === undefined) return;
  if (!isSessionID(value)) {
    throw new HarnessError("params", `Expected qualified ${key}`);
  }
  return value;
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HarnessError("params", "Expected object");
  }
  return value as Record<string, unknown>;
}
export function text(
  params: Record<string, unknown>,
  key: string,
  optional = false,
): string | undefined {
  const value = params[key];
  if (optional && value === undefined) return undefined;
  if (typeof value !== "string" || (!optional && value.length === 0)) {
    throw new HarnessError("params", `Expected ${key} string`);
  }
  return value;
}
