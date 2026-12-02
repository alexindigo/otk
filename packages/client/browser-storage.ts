// SPDX-License-Identifier: LGPL-3.0-only
/** Resolving the property itself can throw when browser persistence is blocked. */
export function browserStorage(
  kind: "localStorage" | "sessionStorage" = "localStorage",
): Storage | null {
  try {
    return globalThis[kind] ?? null;
  } catch {
    return null;
  }
}
