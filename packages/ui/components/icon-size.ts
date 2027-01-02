// SPDX-License-Identifier: LGPL-3.0-only
import type { IconSize } from "./Icon.tsx";

/** The shared default can be replaced by a compact or consumer-owned size. */
export function iconClass(
  size: IconSize = "chrome",
  extra?: string,
): string | undefined {
  const role = size === "inherit" ? undefined : `otk-${size}-icon`;
  return [...new Set([role, ...extra?.split(/\s+/) ?? []].filter(Boolean))]
    .join(" ") || undefined;
}
