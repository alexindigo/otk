// SPDX-License-Identifier: LGPL-3.0-only
import type { ContractFailure } from "@otk/contract";

export class AdapterFailure extends Error implements ContractFailure {
  constructor(
    readonly code: string,
    readonly text: string,
    readonly outcome: ContractFailure["outcome"] = "rejected",
    readonly facts?: ContractFailure["facts"],
  ) {
    super(text);
  }
}

export type ObjectValue = Record<string, unknown>;

export function object(value: unknown): ObjectValue | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as ObjectValue;
  }
}

export function objects(value: unknown): ObjectValue[] {
  return Array.isArray(value)
    ? value.flatMap((item): ObjectValue[] => {
      const row = object(item);
      return row ? [row] : [];
    })
    : [];
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/** Text cut to a number of UTF-8 bytes, never inside a character. */
export function bounded(value: string, limit: number) {
  if (value.length * 3 <= limit) return { value, truncated: false };
  const bytes = new TextEncoder().encode(value);
  if (bytes.length <= limit) return { value, truncated: false };
  return {
    value: new TextDecoder().decode(bytes.subarray(0, limit), { stream: true }),
    truncated: true,
  };
}

export function unavailable(
  text = "Claude Code is unavailable.",
): AdapterFailure {
  return new AdapterFailure("native.unavailable", text, "unavailable");
}
