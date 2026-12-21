// SPDX-License-Identifier: LGPL-3.0-only
import type { TimeText, TokenCount } from "@otk/client";

export type MetaTextPart = string | TimeText | TokenCount;

/** Narrow a metadata text part to a plain string without remounting siblings. */
export function metaTextString(item: MetaTextPart): string | undefined {
  return typeof item === "string" ? item : undefined;
}

/** Narrow a metadata text part to a TokenCount presenter payload. */
export function metaTextToken(item: MetaTextPart): TokenCount | undefined {
  return typeof item !== "string" && "display" in item ? item : undefined;
}

/** Narrow a metadata text part to a TimeText presenter payload. */
export function metaTextTime(item: MetaTextPart): TimeText | undefined {
  return typeof item !== "string" && !("display" in item) ? item : undefined;
}
