// SPDX-License-Identifier: LGPL-3.0-only
import type { ContextTarget } from "@otk/client";
import type { ContextPoint } from "../components/context-target.ts";

/** Preserve the chosen destination, not the visible label of the link. */
export function linkContext(text: string): ContextTarget<{ text: string }> {
  return { kind: "link", data: { text } };
}

/** Canvas URLs have a painted hit target but no DOM node for each range. */
export function linkContextAt(
  lookup: (x: number, y: number) => string | undefined,
  point?: ContextPoint,
): ContextTarget<{ text: string }> | undefined {
  const url = point && lookup(point.x, point.y);
  return url ? linkContext(url) : undefined;
}
