// SPDX-License-Identifier: LGPL-3.0-only
import { parsePartialJson } from "./incremental.ts";

export function parseJson<T = unknown>(
  text: string,
  reviver?: Parameters<typeof JSON.parse>[1],
): T {
  return JSON.parse(text, reviver) as T;
}

export function tryParseJson<T = unknown>(text: string): T | undefined {
  try {
    return parseJson<T>(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

export function parseJsonIncremental(
  text: string,
): { value: unknown; complete: boolean } {
  const value = tryParseJson(text);
  if (value !== undefined) return { value, complete: true };
  return { value: parsePartialJson(text), complete: false };
}

export function parseJsonRecord(
  value: unknown,
  options?: { partial?: boolean },
): Record<string, unknown> {
  if (typeof value === "string") {
    value = options?.partial
      ? parseJsonIncremental(value).value
      : tryParseJson(value);
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function createIncrementalJsonParser(): {
  append(delta: string): void;
  reset(text?: string): void;
  value(): unknown;
  complete(): boolean;
} {
  let text = "";
  let parsed: ReturnType<typeof parseJsonIncremental> | undefined;
  function current() {
    return parsed ??= parseJsonIncremental(text);
  }
  return {
    append(delta: string): void {
      if (!delta) return;
      text += delta;
      parsed = undefined;
    },
    reset(next = ""): void {
      text = next;
      parsed = undefined;
    },
    value(): unknown {
      return current().value;
    },
    complete(): boolean {
      return current().complete;
    },
  };
}
