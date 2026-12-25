// SPDX-License-Identifier: LGPL-3.0-only

export type ObjectValue = Record<string, unknown>;

export function object(value: unknown): ObjectValue | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as ObjectValue;
  }
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

export function expectObject(value: unknown): ObjectValue {
  const result = object(value);
  if (!result) throw new Error("Invalid Codex value");
  return result;
}

export function expectText(value: unknown): string {
  const result = text(value);
  if (!result) throw new Error("Missing Codex text");
  return result;
}
